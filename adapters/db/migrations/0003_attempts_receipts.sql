-- Attempt and outcome rules (docs/design.md). attempt_step and outcome_step are pure decision
-- functions; _apply_attempt is the only code that writes attempt columns, and apply_receipt the
-- only code that writes outcome columns. Counters change in the same transaction as the row.

CREATE TYPE attempt_decision AS (
  verdict text,            -- applied | coerced | rejected
  state attempt_state,
  attempt_no integer,
  uncertain boolean,
  reason text
);

CREATE TYPE attempt_result AS (
  applied boolean,         -- the row changed (as requested, or coerced: see reason)
  state attempt_state,     -- the attempt state after the call
  attempt_no integer,
  reason text              -- null when applied as requested
);

CREATE TYPE claimed_delivery AS (
  delivery_id bigint,
  attempt_no integer,
  delivery_key text,
  channel channel,
  mode delivery_mode,
  resident_id bigint,
  recipient text,
  title text,
  body text
);

CREATE TYPE reap_result AS (
  delivery_id bigint,
  from_attempt_no integer,
  state attempt_state,
  attempt_no integer,
  batch_id bigint
);

-- Hex SHA-256 of "{alertId}:{residentId}:{channel}". Same as core's delivery key.
CREATE FUNCTION delivery_key(p_alert_id uuid, p_resident_id bigint, p_channel channel)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN pg_catalog.encode(
  pg_catalog.sha256(pg_catalog.convert_to(
    p_alert_id::text || ':' || p_resident_id::text || ':' || p_channel::text, 'UTF8')),
  'hex');

-- The attempt transition table. `req_no` is the attempt the writer holds (compare-and-set);
-- `to_state = 'queued'` asks for queued(n + 1). `ambiguous`: the provider may have accepted
-- (500, timeout, reset, expired lease).
CREATE FUNCTION attempt_step(
  cur_state attempt_state, cur_no integer, cur_uncertain boolean, has_outcome boolean,
  mode delivery_mode, max_attempts integer,
  req_no integer, to_state attempt_state, ambiguous boolean)
RETURNS attempt_decision
LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  target attempt_state;
  uncertain boolean := cur_uncertain;
  why text;
BEGIN
  IF req_no < cur_no THEN
    RETURN ROW('rejected', cur_state, cur_no, cur_uncertain, 'stale_attempt')::attempt_decision;
  END IF;
  IF req_no > cur_no THEN
    RETURN ROW('rejected', cur_state, cur_no, cur_uncertain, 'future_attempt')::attempt_decision;
  END IF;

  -- queued(n) -> sending(n): the claim.
  IF to_state = 'sending' THEN
    IF cur_state = 'queued' THEN
      RETURN ROW('applied', 'sending', cur_no, cur_uncertain, NULL)::attempt_decision;
    END IF;
    RETURN ROW('rejected', cur_state, cur_no, cur_uncertain, 'not_claimable')::attempt_decision;
  END IF;

  -- unknown(n) -> accepted(n): a receipt or the worker's late 2xx.
  IF cur_state = 'unknown' AND to_state = 'accepted' THEN
    RETURN ROW('applied', 'accepted', cur_no, cur_uncertain, NULL)::attempt_decision;
  END IF;

  -- Everything else leaves sending(n); accepted and failed are terminal.
  IF cur_state <> 'sending' THEN
    RETURN ROW('rejected', cur_state, cur_no, cur_uncertain,
      CASE WHEN cur_state = to_state THEN 'repeat' ELSE 'invalid_transition' END)::attempt_decision;
  END IF;

  IF to_state = 'accepted' THEN
    RETURN ROW('applied', 'accepted', cur_no, cur_uncertain, NULL)::attempt_decision;
  END IF;

  -- sending(n) -> queued(n + 1) | failed(n) | unknown(n)
  target := to_state;
  IF ambiguous OR to_state = 'unknown' THEN
    uncertain := true;
  END IF;
  IF to_state = 'queued' THEN
    IF ambiguous AND mode = 'unkeyed' THEN
      target := 'unknown';            -- unkeyed: never resend after an ambiguous result
      why := 'unkeyed_no_resend';
    ELSIF cur_no >= max_attempts THEN
      target := 'failed';             -- no attempts left (becomes unknown below if uncertain)
      why := 'attempts_exhausted';
    END IF;
  END IF;
  IF target = 'failed' AND uncertain THEN
    target := 'unknown';              -- an earlier attempt may have been accepted
    why := coalesce(why, 'uncertain_not_failed');
  END IF;
  IF has_outcome AND target <> 'accepted' THEN
    target := 'accepted';             -- a receipt proves acceptance
    why := 'outcome_exists';
  END IF;

  RETURN ROW(
    CASE WHEN target = to_state THEN 'applied' ELSE 'coerced' END,
    target,
    CASE WHEN target = 'queued' THEN cur_no + 1 ELSE cur_no END,
    uncertain,
    why)::attempt_decision;
END
$$;

-- Outcome rules: null -> sent -> delivered | failed. Returns what apply_receipt does.
CREATE FUNCTION outcome_step(cur outcome_state, cur_seq integer, status outcome_state, seq integer)
RETURNS receipt_result
LANGUAGE sql IMMUTABLE
RETURN (CASE
  WHEN cur IS NULL THEN 'applied'
  WHEN cur IN ('delivered', 'failed') AND status IN ('delivered', 'failed')
    THEN CASE WHEN status = cur THEN 'duplicate' ELSE 'contradictory' END
  WHEN cur IN ('delivered', 'failed') THEN 'stale'
  WHEN seq < cur_seq THEN 'stale'
  WHEN status IN ('delivered', 'failed') THEN 'applied'
  ELSE 'duplicate'
END)::receipt_result;

-- Moves one delivery between counter columns. Not executable by af_app.
CREATE FUNCTION _count_move(
  p_alert_id uuid, p_channel channel, p_delivery_id bigint,
  a_from attempt_state, a_to attempt_state, o_from outcome_state, o_to outcome_state)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF a_from IS NOT DISTINCT FROM a_to AND o_from IS NOT DISTINCT FROM o_to THEN
    RETURN;
  END IF;
  UPDATE progress_counters c SET
    queued = c.queued + (a_to IS NOT DISTINCT FROM 'queued')::int - (a_from IS NOT DISTINCT FROM 'queued')::int,
    sending = c.sending + (a_to IS NOT DISTINCT FROM 'sending')::int - (a_from IS NOT DISTINCT FROM 'sending')::int,
    accepted = c.accepted + (a_to IS NOT DISTINCT FROM 'accepted')::int - (a_from IS NOT DISTINCT FROM 'accepted')::int,
    failed = c.failed + (a_to IS NOT DISTINCT FROM 'failed')::int - (a_from IS NOT DISTINCT FROM 'failed')::int,
    unknown = c.unknown + (a_to IS NOT DISTINCT FROM 'unknown')::int - (a_from IS NOT DISTINCT FROM 'unknown')::int,
    outcome_sent = c.outcome_sent + (o_to IS NOT DISTINCT FROM 'sent')::int - (o_from IS NOT DISTINCT FROM 'sent')::int,
    outcome_delivered = c.outcome_delivered + (o_to IS NOT DISTINCT FROM 'delivered')::int - (o_from IS NOT DISTINCT FROM 'delivered')::int,
    outcome_failed = c.outcome_failed + (o_to IS NOT DISTINCT FROM 'failed')::int - (o_from IS NOT DISTINCT FROM 'failed')::int
  WHERE c.alert_id = p_alert_id AND c.channel = p_channel AND c.shard = p_delivery_id % 8;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no progress counter for delivery %', p_delivery_id;
  END IF;
END
$$;

-- The one writer of attempt columns. p_attempt_no null means "the current attempt" (claims).
CREATE FUNCTION _apply_attempt(
  p_delivery_id bigint, p_attempt_no integer, p_to_state attempt_state, p_ambiguous boolean,
  p_provider_message_id text, p_lease_until timestamptz,
  p_source text, p_worker text, p_detail text, p_log_rejection boolean)
RETURNS attempt_result
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  d record;
  s attempt_decision;
  v_no integer;
BEGIN
  SELECT del.id, del.alert_id, del.channel, del.attempt_state, del.attempt_no,
         del.attempt_uncertain, del.outcome_state, ac.mode, ac.max_attempts
    INTO d
    FROM deliveries del
    JOIN alert_channels ac ON ac.alert_id = del.alert_id AND ac.channel = del.channel
   WHERE del.id = p_delivery_id
     FOR UPDATE OF del;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'delivery % does not exist', p_delivery_id USING ERRCODE = 'no_data_found';
  END IF;
  IF p_to_state = 'sending' AND p_lease_until IS NULL THEN
    RAISE EXCEPTION 'a claim needs a lease' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  v_no := coalesce(p_attempt_no, d.attempt_no);
  s := attempt_step(d.attempt_state, d.attempt_no, d.attempt_uncertain, d.outcome_state IS NOT NULL,
                    d.mode, d.max_attempts, v_no, p_to_state, coalesce(p_ambiguous, false));

  IF s.verdict = 'rejected' THEN
    IF p_log_rejection THEN
      INSERT INTO attempt_log (delivery_id, source, worker, requested_attempt_no, requested_state,
        ambiguous, current_state, current_attempt_no, applied, result_state, result_attempt_no,
        reason, provider_message_id, detail)
      VALUES (d.id, p_source, p_worker, v_no, p_to_state, coalesce(p_ambiguous, false),
        d.attempt_state, d.attempt_no, false, d.attempt_state, d.attempt_no,
        s.reason, p_provider_message_id, p_detail);
    END IF;
    RETURN ROW(false, d.attempt_state, d.attempt_no, s.reason)::attempt_result;
  END IF;

  UPDATE deliveries SET
    attempt_state = s.state,
    attempt_no = s.attempt_no,
    attempt_uncertain = s.uncertain,
    attempt_lease_until = CASE WHEN s.state = 'sending' THEN p_lease_until END,
    provider_message_id = CASE
      WHEN s.state = 'accepted' THEN coalesce(p_provider_message_id, provider_message_id)
      ELSE provider_message_id END,
    attempt_updated_at = now()
  WHERE id = d.id;

  PERFORM _count_move(d.alert_id, d.channel, d.id, d.attempt_state, s.state, NULL, NULL);

  IF s.verdict = 'coerced' THEN
    INSERT INTO attempt_log (delivery_id, source, worker, requested_attempt_no, requested_state,
      ambiguous, current_state, current_attempt_no, applied, result_state, result_attempt_no,
      reason, provider_message_id, detail)
    VALUES (d.id, p_source, p_worker, v_no, p_to_state, coalesce(p_ambiguous, false),
      d.attempt_state, d.attempt_no, true, s.state, s.attempt_no,
      s.reason, p_provider_message_id, p_detail);
  END IF;

  RETURN ROW(true, s.state, s.attempt_no, s.reason)::attempt_result;
END
$$;

-- Worker writes: queued(n) -> sending(n) (with p_lease_until), and every move out of sending(n)
-- or unknown(n). p_attempt_no is the attempt the worker holds; an older one is rejected and
-- logged. p_ambiguous: the provider's answer was 500, a timeout or a reset. A keyed 409
-- key_conflict is recorded as to_state 'unknown' (the key already has an acceptance).
CREATE FUNCTION record_attempt(
  p_delivery_id bigint,
  p_attempt_no integer,
  p_to_state attempt_state,
  p_provider_message_id text DEFAULT NULL,
  p_lease_until timestamptz DEFAULT NULL,
  p_ambiguous boolean DEFAULT false,
  p_worker text DEFAULT NULL,
  p_detail text DEFAULT NULL)
RETURNS attempt_result
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_attempt_no IS NULL OR p_to_state IS NULL THEN
    RAISE EXCEPTION 'attempt number and target state are required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN _apply_attempt(p_delivery_id, p_attempt_no, p_to_state, p_ambiguous,
    p_provider_message_id, p_lease_until, 'worker', p_worker, p_detail, true);
END
$$;

-- Claims the delivery's current attempt if it is queued. A delivery that is not queued is not
-- an error here (another worker has it): applied = false, nothing logged.
CREATE FUNCTION claim_delivery(
  p_delivery_id bigint, p_lease_until timestamptz, p_worker text DEFAULT NULL)
RETURNS attempt_result
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
RETURN _apply_attempt(p_delivery_id, NULL, 'sending', false, NULL, p_lease_until,
  'worker', p_worker, NULL, false);

-- Claims every queued delivery of a batch that no other transaction holds, and returns what the
-- worker needs to send them. Rows are taken in counter-shard order (id % 8, then id), so every
-- transaction that moves many deliveries locks the shared counter shards in the same order and
-- concurrent claims cannot deadlock.
CREATE FUNCTION claim_batch_deliveries(
  p_batch_id bigint, p_lease_until timestamptz, p_worker text DEFAULT NULL)
RETURNS SETOF claimed_delivery
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  r record;
  a attempt_result;
BEGIN
  FOR r IN
    SELECT d.id FROM deliveries d
     WHERE d.batch_id = p_batch_id AND d.attempt_state = 'queued'
     ORDER BY d.id % 8, d.id
       FOR UPDATE SKIP LOCKED
  LOOP
    a := _apply_attempt(r.id, NULL, 'sending', false, NULL, p_lease_until, 'worker', p_worker, NULL, false);
    IF a.applied THEN
      RETURN QUERY
        SELECT d.id, a.attempt_no, d.delivery_key, d.channel, ac.mode, d.resident_id,
               CASE d.channel WHEN 'sms' THEN res.phone WHEN 'email' THEN res.email ELSE res.push_token END,
               al.title, al.body
          FROM deliveries d
          JOIN residents res ON res.id = d.resident_id
          JOIN alerts al ON al.id = d.alert_id
          JOIN alert_channels ac ON ac.alert_id = d.alert_id AND ac.channel = d.channel
         WHERE d.id = r.id;
    END IF;
  END LOOP;
END
$$;

-- Receipt consumer. Dedupe on (channel, receipt_id), ignore stale sequences, first terminal wins, log a
-- contradictory terminal without applying it, orphan when no delivery has the key. A receipt
-- for an `unknown` attempt moves it to `accepted`.
CREATE FUNCTION apply_receipt(
  p_receipt_id text,
  p_provider_message_id text,
  p_client_reference text,
  p_channel channel,
  p_status outcome_state,
  p_sequence integer,
  p_occurred_at timestamptz)
RETURNS receipt_result
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_new text;
  d record;
  v_result receipt_result;
BEGIN
  INSERT INTO receipts_log (channel, receipt_id, provider_message_id, client_reference, status,
    sequence, occurred_at, result)
  VALUES (p_channel, p_receipt_id, p_provider_message_id, p_client_reference, p_status,
    p_sequence, p_occurred_at, 'orphan')
  ON CONFLICT (channel, receipt_id) DO NOTHING
  RETURNING receipt_id INTO v_new;
  IF v_new IS NULL THEN
    UPDATE receipts_log SET duplicate_count = duplicate_count + 1
     WHERE channel = p_channel AND receipt_id = p_receipt_id;
    RETURN 'duplicate';
  END IF;

  SELECT del.id, del.alert_id, del.channel, del.attempt_state, del.attempt_no,
         del.outcome_state, del.outcome_sequence
    INTO d
    FROM deliveries del
   WHERE del.delivery_key = p_client_reference
     FOR UPDATE;
  IF NOT FOUND OR d.channel <> p_channel THEN
    RETURN 'orphan';
  END IF;

  v_result := outcome_step(d.outcome_state, d.outcome_sequence, p_status, p_sequence);
  IF v_result = 'applied' THEN
    UPDATE deliveries SET
      outcome_state = p_status,
      outcome_sequence = p_sequence,
      outcome_updated_at = now()
    WHERE id = d.id;
    PERFORM _count_move(d.alert_id, d.channel, d.id, NULL, NULL, d.outcome_state, p_status);
  END IF;

  IF d.attempt_state = 'unknown' THEN
    PERFORM _apply_attempt(d.id, d.attempt_no, 'accepted', false, p_provider_message_id, NULL,
      'receipt', NULL, 'receipt ' || p_receipt_id, true);
  END IF;

  UPDATE receipts_log SET result = v_result, delivery_id = d.id
   WHERE channel = p_channel AND receipt_id = p_receipt_id;
  RETURN v_result;
END
$$;

-- Lease expiry: sending(n) at or past its lease is an ambiguous result (as core's lease_expired). Keyed: queued(n + 1) in a new
-- outbox batch; unkeyed: unknown(n). Attempt limit, uncertainty and outcome rules as in
-- attempt_step. Rows other transactions hold are skipped. The oldest leases are picked; they are
-- then moved in counter-shard order (alert, channel, id % 8), the lock order claim_batch_deliveries
-- and fanout_chunk use, so the reaper cannot deadlock with them.
CREATE FUNCTION reap_expired_leases(
  p_now timestamptz DEFAULT now(), p_limit integer DEFAULT 1000, p_batch_size integer DEFAULT 500)
RETURNS SETOF reap_result
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  r record;
  a attempt_result;
  v_ids bigint[] := '{}';
  v_from integer[] := '{}';
  v_requeued bigint[] := '{}';
BEGIN
  FOR r IN
    SELECT e.id, e.attempt_no FROM (
      SELECT d.id, d.attempt_no, d.alert_id, d.channel FROM deliveries d
       WHERE d.attempt_state = 'sending' AND d.attempt_lease_until <= p_now
       ORDER BY d.attempt_lease_until, d.id
       LIMIT p_limit
         FOR UPDATE SKIP LOCKED
    ) e
     ORDER BY e.alert_id, e.channel, e.id % 8, e.id
  LOOP
    a := _apply_attempt(r.id, r.attempt_no, 'queued', true, NULL, NULL, 'reaper', NULL, NULL, true);
    v_ids := v_ids || r.id;
    v_from := v_from || r.attempt_no;
    IF a.applied AND a.state = 'queued' THEN
      v_requeued := v_requeued || r.id;
    END IF;
  END LOOP;

  IF cardinality(v_requeued) > 0 THEN
    WITH n AS MATERIALIZED (
      SELECT d.id, d.alert_id, d.channel,
             (row_number() OVER (PARTITION BY d.alert_id, d.channel ORDER BY d.id) - 1) / p_batch_size AS bno
        FROM deliveries d WHERE d.id = ANY (v_requeued)
    ), b AS MATERIALIZED (
      SELECT n.alert_id, n.channel, n.bno, count(*)::integer AS cnt,
             nextval('batches_id_seq'::regclass) AS new_batch_id
        FROM n GROUP BY n.alert_id, n.channel, n.bno
    ), ins AS (
      INSERT INTO batches (id, alert_id, channel, delivery_count, origin)
      SELECT b.new_batch_id, b.alert_id, b.channel, b.cnt, 'reaper' FROM b
    )
    UPDATE deliveries d SET batch_id = b.new_batch_id
      FROM n JOIN b ON b.alert_id = n.alert_id AND b.channel = n.channel AND b.bno = n.bno
     WHERE d.id = n.id;
  END IF;

  RETURN QUERY
    SELECT u.id, u.from_no, d.attempt_state, d.attempt_no, d.batch_id
      FROM unnest(v_ids, v_from) AS u(id, from_no)
      JOIN deliveries d ON d.id = u.id
     ORDER BY u.id;
END
$$;

GRANT EXECUTE ON FUNCTION
  delivery_key(uuid, bigint, channel),
  attempt_step(attempt_state, integer, boolean, boolean, delivery_mode, integer, integer, attempt_state, boolean),
  outcome_step(outcome_state, integer, outcome_state, integer),
  record_attempt(bigint, integer, attempt_state, text, timestamptz, boolean, text, text),
  claim_delivery(bigint, timestamptz, text),
  claim_batch_deliveries(bigint, timestamptz, text),
  apply_receipt(text, text, text, channel, outcome_state, integer, timestamptz),
  reap_expired_leases(timestamptz, integer, integer)
TO af_app;

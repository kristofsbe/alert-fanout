-- An acceptance proven by a receipt keeps the receipt's providerMessageId.
-- When a receipt arrived while the attempt was still `sending`, a later worker result without a
-- providerMessageId (500, timeout) or a reaped lease ended `accepted` (outcome_exists) with
-- provider_message_id null: an accepted delivery that could not be matched to the provider's
-- acceptance. Fallback now: the providerMessageId of the first receipt applied to the delivery.
-- Otherwise the same function as in 0003 (CREATE OR REPLACE keeps its privileges: none for af_app).
CREATE OR REPLACE FUNCTION _apply_attempt(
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
      WHEN s.state = 'accepted' THEN coalesce(p_provider_message_id, provider_message_id,
        (SELECT r.provider_message_id FROM receipts_log r
          WHERE r.delivery_id = d.id AND r.result <> 'orphan'
          ORDER BY r.received_at, r.receipt_id LIMIT 1))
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

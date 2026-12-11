-- Per-delivery claim for the channel worker (docs/design.md flow 4: claim each delivery just
-- before it is sent). claim_batch_deliveries leases a whole batch at once, so a worker crash left
-- every unsent delivery of the batch in `sending` until its lease expired, and the reaper then
-- made all of them uncertain (unkeyed: `unknown`, although none was sent). With this function a
-- crash leaves only the sends in flight in `sending`; the rest stay `queued` for the redelivered
-- message.

-- Claims one queued delivery and returns what the worker needs to send it. No row when the
-- delivery is not queued or another transaction holds it.
CREATE FUNCTION claim_delivery_for_send(
  p_delivery_id bigint, p_lease_until timestamptz, p_worker text DEFAULT NULL)
RETURNS SETOF claimed_delivery
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_id bigint;
  a attempt_result;
BEGIN
  SELECT d.id INTO v_id FROM deliveries d
   WHERE d.id = p_delivery_id AND d.attempt_state = 'queued'
     FOR UPDATE SKIP LOCKED;
  IF v_id IS NULL THEN
    RETURN;
  END IF;
  a := _apply_attempt(v_id, NULL, 'sending', false, NULL, p_lease_until, 'worker', p_worker, NULL, false);
  IF a.applied THEN
    RETURN QUERY
      SELECT d.id, a.attempt_no, d.delivery_key, d.channel, ac.mode, d.resident_id,
             CASE d.channel WHEN 'sms' THEN res.phone WHEN 'email' THEN res.email ELSE res.push_token END,
             al.title, al.body
        FROM deliveries d
        JOIN residents res ON res.id = d.resident_id
        JOIN alerts al ON al.id = d.alert_id
        JOIN alert_channels ac ON ac.alert_id = d.alert_id AND ac.channel = d.channel
       WHERE d.id = v_id;
  END IF;
END
$$;

GRANT EXECUTE ON FUNCTION claim_delivery_for_send(bigint, timestamptz, text) TO af_app;

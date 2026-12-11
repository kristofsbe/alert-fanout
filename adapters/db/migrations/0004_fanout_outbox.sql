-- Fan-out and the transactional outbox.

CREATE TYPE fanout_result AS (
  inserted integer,        -- deliveries created by this chunk
  batches integer,         -- outbox rows created by this chunk
  cursor_resident_id bigint,
  done boolean
);

-- Leases open fan-out jobs. A job whose lease expired, or that this owner already holds, can be
-- claimed again.
CREATE FUNCTION claim_fanout_jobs(
  p_owner text, p_limit integer, p_lease_until timestamptz, p_now timestamptz DEFAULT now())
RETURNS SETOF uuid
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH c AS (
    SELECT j.alert_id FROM fanout_jobs j
     WHERE NOT j.done
       AND (j.lease_until IS NULL OR j.lease_until < p_now OR j.lease_owner = p_owner)
     ORDER BY j.created_at, j.alert_id
     LIMIT p_limit
       FOR UPDATE SKIP LOCKED
  )
  UPDATE fanout_jobs j
     SET lease_owner = p_owner, lease_until = p_lease_until, updated_at = now()
    FROM c
   WHERE j.alert_id = c.alert_id
  RETURNING j.alert_id;
$$;

-- One chunk: the next p_chunk_size residents inside the area (by id, after the cursor), their
-- deliveries for the alert's channels they prefer, the outbox rows (p_batch_size deliveries
-- per batch and channel), the counters and the cursor, all in the caller's transaction. A crash
-- rolls all of it back; repeating a chunk inserts nothing new. With p_owner, the caller must
-- hold the job's lease (SQLSTATE AF001 otherwise).
CREATE FUNCTION fanout_chunk(
  p_alert_id uuid, p_chunk_size integer DEFAULT 1000, p_batch_size integer DEFAULT 500,
  p_owner text DEFAULT NULL)
RETURNS fanout_result
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  j record;
  v_area geometry;
  v_ids bigint[];
  v_inserted integer := 0;
  v_batches integer := 0;
  v_cursor bigint;
  v_done boolean;
BEGIN
  IF p_chunk_size < 1 OR p_batch_size < 1 THEN
    RAISE EXCEPTION 'chunk and batch size must be positive' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT f.cursor_resident_id, f.done, f.lease_owner, f.lease_until INTO j
    FROM fanout_jobs f WHERE f.alert_id = p_alert_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no fan-out job for alert %', p_alert_id USING ERRCODE = 'no_data_found';
  END IF;
  IF p_owner IS NOT NULL AND (j.lease_owner IS DISTINCT FROM p_owner OR j.lease_until < now()) THEN
    RAISE EXCEPTION 'fan-out lease for alert % is not held by %', p_alert_id, p_owner USING ERRCODE = 'AF001';
  END IF;
  IF j.done THEN
    RETURN ROW(0, 0, j.cursor_resident_id, true)::fanout_result;
  END IF;

  SELECT a.area INTO v_area FROM alerts a WHERE a.id = p_alert_id;

  SELECT coalesce(array_agg(s.id ORDER BY s.id), '{}') INTO v_ids
    FROM (
      SELECT r.id FROM residents r
       WHERE ST_Covers(v_area, r.location) AND r.id > j.cursor_resident_id
       ORDER BY r.id
       LIMIT p_chunk_size
    ) s;

  IF cardinality(v_ids) > 0 THEN
    WITH cand AS (
      SELECT r.id AS resident_id, ac.channel
        FROM residents r
        JOIN alert_channels ac ON ac.alert_id = p_alert_id AND ac.channel = ANY (r.channels)
       WHERE r.id = ANY (v_ids)
         AND NOT EXISTS (
           SELECT 1 FROM deliveries x
            WHERE x.alert_id = p_alert_id AND x.resident_id = r.id AND x.channel = ac.channel)
    ), numbered AS MATERIALIZED (
      SELECT c.resident_id, c.channel,
             (row_number() OVER (PARTITION BY c.channel ORDER BY c.resident_id) - 1) / p_batch_size AS bno
        FROM cand c
    ), b AS MATERIALIZED (
      SELECT n.channel, n.bno, count(*)::integer AS cnt,
             nextval('batches_id_seq'::regclass) AS new_batch_id
        FROM numbered n GROUP BY n.channel, n.bno
    ), ins_b AS (
      INSERT INTO batches (id, alert_id, channel, delivery_count, origin)
      SELECT b.new_batch_id, p_alert_id, b.channel, b.cnt, 'fanout' FROM b
      RETURNING id
    ), ins_d AS (
      INSERT INTO deliveries (alert_id, resident_id, channel, delivery_key, batch_id)
      SELECT p_alert_id, n.resident_id, n.channel,
             delivery_key(p_alert_id, n.resident_id, n.channel), b.new_batch_id
        FROM numbered n JOIN b ON b.channel = n.channel AND b.bno = n.bno
       ORDER BY n.channel, n.resident_id
      ON CONFLICT DO NOTHING
      RETURNING id, channel
    ), up AS (
      INSERT INTO progress_counters AS pc (alert_id, channel, shard, total, queued)
      SELECT p_alert_id, i.channel, (i.id % 8)::smallint, count(*), count(*)
        FROM ins_d i
       GROUP BY i.channel, (i.id % 8)::smallint
       ORDER BY 2, 3
      ON CONFLICT (alert_id, channel, shard) DO UPDATE
        SET total = pc.total + excluded.total, queued = pc.queued + excluded.queued
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM ins_d), (SELECT count(*) FROM ins_b)
      INTO v_inserted, v_batches;
  END IF;

  v_cursor := coalesce(v_ids[cardinality(v_ids)], j.cursor_resident_id);
  v_done := cardinality(v_ids) < p_chunk_size;
  UPDATE fanout_jobs SET
    cursor_resident_id = v_cursor,
    done = v_done,
    lease_owner = CASE WHEN v_done THEN NULL ELSE lease_owner END,
    lease_until = CASE WHEN v_done THEN NULL ELSE lease_until END,
    updated_at = now()
  WHERE alert_id = p_alert_id;

  RETURN ROW(v_inserted, v_batches, v_cursor, v_done)::fanout_result;
END
$$;

-- Dispatcher: leases unpublished batches nobody holds (or whose lease expired).
CREATE FUNCTION claim_batches(
  p_owner text, p_limit integer, p_lease_until timestamptz, p_now timestamptz DEFAULT now())
RETURNS SETOF batches
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH c AS (
    SELECT b.id FROM batches b
     WHERE b.published_at IS NULL
       AND (b.lease_until IS NULL OR b.lease_until < p_now)
     ORDER BY b.id
     LIMIT p_limit
       FOR UPDATE SKIP LOCKED
  )
  UPDATE batches b
     SET lease_owner = p_owner, lease_until = p_lease_until
    FROM c
   WHERE b.id = c.id
  RETURNING b.*;
$$;

-- After a broker confirm without a return. True when this owner holds the batch (also when it
-- was already marked); false when another owner has it.
CREATE FUNCTION mark_batch_published(p_batch_id bigint, p_owner text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH u AS (
    UPDATE batches SET published_at = coalesce(published_at, now())
     WHERE id = p_batch_id AND lease_owner = p_owner
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM u);
$$;

GRANT EXECUTE ON FUNCTION
  claim_fanout_jobs(text, integer, timestamptz, timestamptz),
  fanout_chunk(uuid, integer, integer, text),
  claim_batches(text, integer, timestamptz, timestamptz),
  mark_batch_published(bigint, text)
TO af_app;

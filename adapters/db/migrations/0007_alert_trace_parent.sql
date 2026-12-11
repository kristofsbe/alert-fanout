-- The W3C traceparent of the request that created the alert (app/telemetry.ts). Fan-out and the
-- dispatcher read it to continue the alert's trace in other processes. Null when tracing is off.
ALTER TABLE alerts ADD COLUMN trace_parent text
  CONSTRAINT alerts_trace_parent_format
    CHECK (trace_parent ~ '^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$');

-- Written once with the alert; like the other alert columns, never updated.
GRANT INSERT (trace_parent) ON alerts TO af_app;

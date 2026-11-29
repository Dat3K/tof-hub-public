BEGIN;
-- The ingress controller may fence NEW claims without revoking a live job's
-- fenced lease or trusting a worker to withdraw its own presence heartbeat.
CREATE TABLE queue_worker_controls (
  node_id TEXT PRIMARY KEY CHECK (node_id ~ '^[a-z][a-z0-9_-]{0,63}$'),
  claims_enabled BOOLEAN NOT NULL DEFAULT true,
  claims_until TIMESTAMPTZ(3),
  reason_code TEXT NOT NULL CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON queue_worker_controls FROM PUBLIC;
COMMIT;

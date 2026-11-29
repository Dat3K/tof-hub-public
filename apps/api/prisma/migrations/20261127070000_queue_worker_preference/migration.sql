BEGIN;
CREATE TABLE queue_worker_presence (
  node_id TEXT PRIMARY KEY CHECK (node_id ~ '^[a-z][a-z0-9_-]{0,63}$'),
  worker_id TEXT NOT NULL,
  handlers JSONB NOT NULL CHECK (jsonb_typeof(handlers)='object'),
  ready_until TIMESTAMPTZ(3) NOT NULL,
  heartbeat_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp()
);
COMMIT;

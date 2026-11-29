BEGIN;
-- Default remains serial until the owner explicitly applies deployment dotenv.
CREATE TABLE queue_runtime_policy (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK(singleton),
  max_running INTEGER NOT NULL DEFAULT 1 CHECK(max_running BETWEEN 1 AND 4),
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO queue_runtime_policy(singleton) VALUES(true);
REVOKE ALL ON queue_runtime_policy FROM PUBLIC;
CREATE UNIQUE INDEX queue_jobs_one_processing_kind ON queue_jobs(kind) WHERE state='processing';
CREATE FUNCTION guard_queue_running_limit() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state='processing' AND (TG_OP='INSERT' OR OLD.state IS DISTINCT FROM 'processing') THEN
    PERFORM pg_advisory_xact_lock(734921);
    IF (SELECT count(*) FROM queue_jobs WHERE state='processing' AND id<>NEW.id)
      >= (SELECT max_running FROM queue_runtime_policy WHERE singleton)
      THEN RAISE EXCEPTION 'Queue concurrent processing limit reached'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER queue_running_limit BEFORE INSERT OR UPDATE OF state ON queue_jobs
  FOR EACH ROW EXECUTE FUNCTION guard_queue_running_limit();
COMMIT;

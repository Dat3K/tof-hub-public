BEGIN;
ALTER TABLE queue_jobs ADD COLUMN retry_baseline INTEGER NOT NULL DEFAULT 0;
ALTER TABLE queue_jobs ADD COLUMN quarantined_at TIMESTAMPTZ(3);
ALTER TABLE queue_jobs ADD COLUMN replacement_job_id TEXT;
ALTER TABLE queue_jobs ADD COLUMN archive_sha256 TEXT;
ALTER TABLE queue_jobs ADD COLUMN replayed_from_job_id TEXT;
CREATE TABLE queue_job_controls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id TEXT NOT NULL REFERENCES queue_jobs(id) ON DELETE CASCADE ON UPDATE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('quarantine','retry','replay')),
  actor TEXT NOT NULL CHECK (actor IN ('worker','operator')),
  reason_code TEXT NOT NULL,
  lease_version INTEGER NOT NULL,
  replacement_job_id TEXT,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX queue_job_controls_job_created_idx ON queue_job_controls(job_id,created_at);
CREATE INDEX queue_jobs_retained_payload_idx ON queue_jobs(seq)
  WHERE payload IS NOT NULL OR payload_bytes IS NOT NULL;

-- An application rollback must not let the old history pruner erase accepted
-- files/checkpoints that the new release quarantined for repair.
CREATE FUNCTION retain_quarantined_queue_job() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.quarantined_at IS NOT NULL THEN RETURN NULL; END IF;
  IF OLD.replacement_job_id IS NOT NULL AND EXISTS (SELECT 1 FROM queue_jobs replacement WHERE replacement.id=OLD.replacement_job_id
    AND (replacement.finished_at IS NULL OR replacement.quarantined_at IS NOT NULL OR replacement.finished_at>clock_timestamp()-interval '24 hours'))
  THEN RETURN NULL; END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER retain_quarantined_queue_job BEFORE DELETE ON queue_jobs
  FOR EACH ROW EXECUTE FUNCTION retain_quarantined_queue_job();

-- The older application's admission check does not know about quarantine.
-- Keep the same hard 128-MiB / 21-retained-job ceiling even during rollback.
CREATE FUNCTION bound_retained_queue_payloads() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE retained_count BIGINT; retained_bytes BIGINT; incoming_bytes BIGINT;
BEGIN
  incoming_bytes=COALESCE(NEW.payload_bytes,octet_length(NEW.payload),0);
  IF NEW.payload IS NULL AND NEW.payload_bytes IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(734921);
  SELECT count(*),COALESCE(sum(COALESCE(payload_bytes,octet_length(payload),0)),0)
    INTO retained_count,retained_bytes FROM queue_jobs
    WHERE payload IS NOT NULL OR payload_bytes IS NOT NULL;
  IF incoming_bytes>67108864 OR retained_count>=21 OR retained_bytes+incoming_bytes>134217728 THEN
    RAISE EXCEPTION 'Retained queue payload budget exceeded' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bound_retained_queue_payloads BEFORE INSERT ON queue_jobs
  FOR EACH ROW EXECUTE FUNCTION bound_retained_queue_payloads();
COMMIT;

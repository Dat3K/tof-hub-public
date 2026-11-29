-- Durable progress only; no user payload, private result or second authoritative queue.
CREATE TABLE ranking_warmup_state (
  consumer_id TEXT PRIMARY KEY REFERENCES projection_consumers(id) ON DELETE RESTRICT,
  revision TEXT,
  completed_revision TEXT,
  cursor INTEGER NOT NULL DEFAULT 0 CHECK (cursor >= 0),
  last_daily TEXT,
  lease_id UUID,
  lease_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
-- A source revision can stop changing while Projector still has work. Fence
-- cache visibility again when a ranking-related job actually completes.
INSERT INTO scoring_revisions(id,fingerprint,updated_at) VALUES ('ranking:completed-jobs','0',clock_timestamp()) ON CONFLICT DO NOTHING;
CREATE FUNCTION bump_ranking_completion_revision() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NEW.state='complete' AND OLD.state<>'complete' AND NEW.kind IN ('players-import','build-import','build-profile') THEN
    UPDATE public.scoring_revisions SET fingerprint=(fingerprint::bigint+1)::text,updated_at=clock_timestamp() WHERE id='ranking:completed-jobs';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION bump_ranking_completion_revision() FROM PUBLIC;
CREATE TRIGGER ranking_completion_revision AFTER UPDATE OF state ON queue_jobs
FOR EACH ROW EXECUTE FUNCTION bump_ranking_completion_revision();

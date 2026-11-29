BEGIN;
ALTER TABLE queue_jobs ADD COLUMN projection_fingerprint TEXT
  CHECK (projection_fingerprint IS NULL OR projection_fingerprint ~ '^[a-f0-9]{64}$');
CREATE TABLE queue_projection_requirements (
  job_id TEXT NOT NULL REFERENCES queue_jobs(id) ON DELETE CASCADE,
  event_id UUID NOT NULL REFERENCES core_projection_events(id) ON DELETE RESTRICT,
  PRIMARY KEY(job_id,event_id)
);
CREATE INDEX queue_projection_requirements_event_idx ON queue_projection_requirements(event_id);
CREATE TABLE projection_consumer_bindings (
  consumer_id TEXT PRIMARY KEY REFERENCES projection_consumers(id) ON DELETE RESTRICT,
  login_name TEXT NOT NULL UNIQUE
);
CREATE TABLE core_projection_publications (
  consumer_id TEXT PRIMARY KEY REFERENCES projection_consumers(id) ON DELETE RESTRICT,
  generation_id UUID NOT NULL,
  fingerprint TEXT NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  announced_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp()
);
-- The routing authority changes this row when it changes the serving origin.
-- Receipt existence on an unrelated/non-serving node cannot finish an import.
CREATE TABLE projection_serving_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  consumer_id TEXT NOT NULL REFERENCES projection_consumers(id) ON DELETE RESTRICT,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO projection_serving_state(singleton,consumer_id) VALUES (true,'primary');

CREATE FUNCTION announce_projection_generation(p_generation UUID,p_fingerprint TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE consumer TEXT;
BEGIN
  SELECT consumer_id INTO STRICT consumer FROM public.projection_consumer_bindings WHERE login_name=session_user::text;
  IF p_generation IS NULL THEN
    DELETE FROM public.core_projection_publications WHERE consumer_id=consumer;
    RETURN;
  END IF;
  IF p_fingerprint IS NULL OR p_fingerprint !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Invalid projection fingerprint'; END IF;
  INSERT INTO public.core_projection_publications(consumer_id,generation_id,fingerprint)
    VALUES (consumer,p_generation,p_fingerprint)
    ON CONFLICT(consumer_id) DO UPDATE SET generation_id=EXCLUDED.generation_id,
      fingerprint=EXCLUDED.fingerprint,announced_at=clock_timestamp();
END $$;
REVOKE ALL ON FUNCTION announce_projection_generation(UUID,TEXT) FROM PUBLIC;
CREATE FUNCTION lock_projection_serving_publication()
RETURNS TABLE(consumer_id TEXT,generation_id UUID,fingerprint TEXT)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT p.consumer_id,p.generation_id,p.fingerprint FROM public.projection_serving_state s
  JOIN public.core_projection_publications p ON p.consumer_id=s.consumer_id
  WHERE s.singleton AND p.announced_at>clock_timestamp()-interval '45 seconds' FOR SHARE OF s,p
$$;
REVOKE ALL ON FUNCTION lock_projection_serving_publication() FROM PUBLIC;

CREATE OR REPLACE FUNCTION guard_core_projection_event() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.transaction_id<>txid_current() THEN RAISE EXCEPTION 'Outbox transaction mismatch'; END IF;
    RETURN NEW;
  ELSIF TG_OP='UPDATE' THEN
    IF OLD.transaction_id<>txid_current() OR NEW.id<>OLD.id OR NEW.sequence<>OLD.sequence
      OR NEW.transaction_id<>OLD.transaction_id OR NEW.player_id<>OLD.player_id OR NEW.created_at<>OLD.created_at
    THEN RAISE EXCEPTION 'Committed outbox events are immutable'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.created_at>clock_timestamp()-interval '10 minutes'
    OR EXISTS (SELECT 1 FROM queue_projection_requirements q WHERE q.event_id=OLD.id)
    OR EXISTS (SELECT 1 FROM projection_consumers c WHERE c.required AND NOT EXISTS
      (SELECT 1 FROM core_projection_receipts r WHERE r.consumer_id=c.id AND r.event_id=OLD.id))
  THEN RAISE EXCEPTION 'Outbox event still requires retention'; END IF;
  RETURN OLD;
END $$;
COMMIT;

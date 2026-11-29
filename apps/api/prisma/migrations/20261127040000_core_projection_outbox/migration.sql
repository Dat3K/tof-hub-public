BEGIN;

-- Capture attribution is source input, not a score. Preserve its exact legacy
-- per-track value before ratings move to local databases/generations.
CREATE TABLE player_rating_sources (
  player_id TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE ON UPDATE CASCADE,
  build_by_track JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(build_by_track)='object')
);
INSERT INTO player_rating_sources(player_id,build_by_track)
  SELECT player_id,jsonb_object_agg(track,build_id) FROM player_scores GROUP BY player_id;
CREATE TABLE player_import_tombstones (
  player_id TEXT PRIMARY KEY,
  epoch UUID NOT NULL,
  source_revision BIGINT NOT NULL,
  deleted_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE core_projection_budget (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled BOOLEAN NOT NULL DEFAULT false,
  retained_events BIGINT NOT NULL DEFAULT 0 CHECK (retained_events>=0),
  max_events BIGINT NOT NULL DEFAULT 200000 CHECK (max_events>0),
  CHECK (retained_events<=max_events)
);
INSERT INTO core_projection_budget(singleton) VALUES (true);

CREATE TABLE projection_consumers (
  id TEXT PRIMARY KEY,
  required BOOLEAN NOT NULL DEFAULT true
);
INSERT INTO projection_consumers(id) VALUES ('primary'),('worker');

CREATE TABLE core_projection_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sequence BIGSERIAL NOT NULL UNIQUE,
  transaction_id BIGINT NOT NULL DEFAULT txid_current(),
  player_id TEXT NOT NULL,
  source_epoch UUID NOT NULL,
  source_revision BIGINT NOT NULL CHECK (source_revision>=0),
  kind TEXT NOT NULL CHECK (kind IN ('changed','deleted')),
  scoring_fingerprint TEXT,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(transaction_id,player_id)
);
CREATE TABLE core_projection_receipts (
  consumer_id TEXT NOT NULL REFERENCES projection_consumers(id) ON DELETE RESTRICT,
  event_id UUID NOT NULL REFERENCES core_projection_events(id) ON DELETE CASCADE,
  generation_id UUID NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('applied','superseded')),
  acknowledged_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(consumer_id,event_id)
);
CREATE INDEX core_projection_receipts_event_idx ON core_projection_receipts(event_id);

-- SELECT FOR SHARE otherwise requires an UPDATE grant on a source table. Fixed
-- owner functions expose only the two locks needed by restricted projectors.
CREATE FUNCTION lock_projection_player_version(p_player_id TEXT) RETURNS TABLE(epoch UUID,revision BIGINT)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT v.epoch,v.source_revision FROM public.player_import_versions v WHERE v.player_id=p_player_id FOR SHARE
$$;
CREATE FUNCTION lock_projection_event(p_event_id UUID)
RETURNS TABLE(id UUID,player_id TEXT,source_epoch UUID,source_revision BIGINT,kind TEXT)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT e.id,e.player_id,e.source_epoch,e.source_revision,e.kind FROM public.core_projection_events e WHERE e.id=p_event_id FOR SHARE
$$;
REVOKE ALL ON FUNCTION lock_projection_player_version(TEXT),lock_projection_event(UUID) FROM PUBLIC;

CREATE FUNCTION account_core_projection_event() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  -- AFTER INSERT counts only real inserts, not a same-transaction UPSERT's
  -- conflict path. Constraint failure rolls source + event back together.
  UPDATE core_projection_budget SET retained_events=retained_events+CASE WHEN TG_OP='INSERT' THEN 1 ELSE -1 END WHERE singleton;
  RETURN NULL;
END $$;
-- Charge at commit, so an open producer transaction does not hold the global
-- budget row while another player's source transaction is doing its work.
CREATE CONSTRAINT TRIGGER core_projection_event_budget AFTER INSERT OR DELETE ON core_projection_events
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION account_core_projection_event();
CREATE FUNCTION refuse_core_projection_truncate() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Projection history requires acknowledged bounded cleanup'; END $$;
CREATE TRIGGER core_projection_no_truncate BEFORE TRUNCATE ON core_projection_events
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_core_projection_truncate();

-- An event can coalesce while its creating transaction is still open. Once
-- committed it is immutable. Sequence allocation is NEVER an apply watermark.
CREATE FUNCTION guard_core_projection_event() RETURNS TRIGGER LANGUAGE plpgsql AS $$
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
    OR EXISTS (SELECT 1 FROM projection_consumers c WHERE c.required AND NOT EXISTS
      (SELECT 1 FROM core_projection_receipts r WHERE r.consumer_id=c.id AND r.event_id=OLD.id))
  THEN RAISE EXCEPTION 'Outbox event still requires retention'; END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER core_projection_event_guard BEFORE INSERT OR UPDATE OR DELETE ON core_projection_events
  FOR EACH ROW EXECUTE FUNCTION guard_core_projection_event();

CREATE FUNCTION enqueue_core_projection_event(p_id TEXT,p_epoch UUID,p_revision BIGINT,p_kind TEXT) RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
  -- Expand migrations can be installed before worker activation. Full Core
  -- scans/reconciliation cover pre-activation writes; live capture is opt-in.
  IF NOT (SELECT enabled FROM core_projection_budget WHERE singleton) THEN RETURN; END IF;
  INSERT INTO core_projection_events(player_id,source_epoch,source_revision,kind,scoring_fingerprint)
  VALUES (p_id,p_epoch,p_revision,p_kind,NULLIF(current_setting('tof.import_scoring',true),''))
  ON CONFLICT(transaction_id,player_id) DO UPDATE SET
    source_epoch=EXCLUDED.source_epoch,source_revision=EXCLUDED.source_revision,
    kind=EXCLUDED.kind,scoring_fingerprint=EXCLUDED.scoring_fingerprint;
END $$;

-- Extend the planning fence used by all source writers. Legacy score-only
-- mutations still fence import plans but are not authoritative source events.
CREATE OR REPLACE FUNCTION bump_player_import_versions(ids TEXT[], projection BOOLEAN) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE stamp RECORD;
BEGIN
  FOR stamp IN
    INSERT INTO player_import_versions(player_id,source_revision,projection_revision)
      SELECT id,CASE WHEN projection THEN 0 ELSE 1 END,CASE WHEN projection THEN 1 ELSE 0 END
      FROM players WHERE id=ANY(ids) ORDER BY id
    ON CONFLICT(player_id) DO UPDATE SET
      source_revision=player_import_versions.source_revision+CASE WHEN projection THEN 0 ELSE 1 END,
      projection_revision=player_import_versions.projection_revision+CASE WHEN projection THEN 1 ELSE 0 END
    RETURNING player_id,epoch,source_revision
  LOOP
    IF NOT projection THEN
      PERFORM enqueue_core_projection_event(stamp.player_id,stamp.epoch,stamp.source_revision,'changed');
    END IF;
  END LOOP;
END $$;

CREATE FUNCTION tombstone_core_projection_player() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE stamp RECORD;
BEGIN
  IF TG_OP='DELETE' THEN
    SELECT * INTO STRICT stamp FROM player_import_versions WHERE player_id=OLD.id FOR UPDATE;
    INSERT INTO player_import_tombstones(player_id,epoch,source_revision) VALUES (OLD.id,stamp.epoch,stamp.source_revision+1)
      ON CONFLICT(player_id) DO UPDATE SET epoch=EXCLUDED.epoch,source_revision=EXCLUDED.source_revision,deleted_at=clock_timestamp();
    PERFORM enqueue_core_projection_event(OLD.id,stamp.epoch,stamp.source_revision+1,'deleted');
    RETURN OLD;
  END IF;
  -- TRUNCATE has no row triggers. Capture tombstones before FK-cascaded state disappears.
  FOR stamp IN SELECT * FROM player_import_versions ORDER BY player_id FOR UPDATE LOOP
    INSERT INTO player_import_tombstones(player_id,epoch,source_revision) VALUES (stamp.player_id,stamp.epoch,stamp.source_revision+1)
      ON CONFLICT(player_id) DO UPDATE SET epoch=EXCLUDED.epoch,source_revision=EXCLUDED.source_revision,deleted_at=clock_timestamp();
    PERFORM enqueue_core_projection_event(stamp.player_id,stamp.epoch,stamp.source_revision+1,'deleted');
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER player_projection_delete BEFORE DELETE ON players
  FOR EACH ROW EXECUTE FUNCTION tombstone_core_projection_player();
CREATE TRIGGER player_projection_truncate BEFORE TRUNCATE ON players
  FOR EACH STATEMENT EXECUTE FUNCTION tombstone_core_projection_player();

-- A stale import can add a former nickname without changing the main profile.
-- Public name search still needs a source event; private observations stay out.
CREATE FUNCTION track_player_projection_name() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE ids TEXT[];
BEGIN
  IF TG_OP<>'INSERT' THEN ids=array_append(ids,OLD.player_id); END IF;
  IF TG_OP<>'DELETE' THEN ids=array_append(ids,NEW.player_id); END IF;
  PERFORM bump_player_import_versions(ids,false);
  RETURN NULL;
END $$;
CREATE TRIGGER player_name_projection_source AFTER INSERT OR UPDATE OR DELETE ON player_names
  FOR EACH ROW EXECUTE FUNCTION track_player_projection_name();
CREATE TRIGGER player_name_projection_truncate AFTER TRUNCATE ON player_names
  FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_truncate();

CREATE TRIGGER rating_source_projection_change AFTER INSERT OR UPDATE OR DELETE ON player_rating_sources
  FOR EACH ROW EXECUTE FUNCTION track_player_projection_name();
CREATE TRIGGER rating_source_projection_truncate AFTER TRUNCATE ON player_rating_sources
  FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_truncate();

-- Keep attribution during the compatibility window without a row trigger per
-- score. A formula-only rescore with unchanged attribution emits no source event.
CREATE FUNCTION capture_player_rating_sources() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO player_rating_sources(player_id,build_by_track)
    SELECT player_id,jsonb_object_agg(track,build_id) FROM rating_new_rows GROUP BY player_id
  ON CONFLICT(player_id) DO UPDATE SET build_by_track=player_rating_sources.build_by_track||EXCLUDED.build_by_track
    WHERE player_rating_sources.build_by_track IS DISTINCT FROM player_rating_sources.build_by_track||EXCLUDED.build_by_track;
  RETURN NULL;
END $$;
CREATE TRIGGER player_rating_source_insert AFTER INSERT ON player_scores
  REFERENCING NEW TABLE AS rating_new_rows FOR EACH STATEMENT EXECUTE FUNCTION capture_player_rating_sources();
CREATE TRIGGER player_rating_source_update AFTER UPDATE ON player_scores
  REFERENCING NEW TABLE AS rating_new_rows FOR EACH STATEMENT EXECUTE FUNCTION capture_player_rating_sources();

CREATE FUNCTION clear_deleted_rating_build() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  UPDATE player_rating_sources s SET build_by_track=(SELECT jsonb_object_agg(key,CASE WHEN value=to_jsonb(OLD.id) THEN 'null'::jsonb ELSE value END)
    FROM jsonb_each(s.build_by_track)) WHERE EXISTS (SELECT 1 FROM jsonb_each(s.build_by_track) WHERE value=to_jsonb(OLD.id));
  RETURN NULL;
END $$;
CREATE TRIGGER rating_build_deleted AFTER DELETE ON builds FOR EACH ROW EXECUTE FUNCTION clear_deleted_rating_build();
CREATE FUNCTION clear_truncated_rating_builds() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  UPDATE player_rating_sources s SET build_by_track=(SELECT coalesce(jsonb_object_agg(key,'null'::jsonb),'{}'::jsonb) FROM jsonb_each(s.build_by_track))
    WHERE EXISTS(SELECT 1 FROM jsonb_each(s.build_by_track) WHERE value<>'null'::jsonb);
  RETURN NULL;
END $$;
CREATE TRIGGER rating_builds_truncated BEFORE TRUNCATE ON builds FOR EACH STATEMENT EXECUTE FUNCTION clear_truncated_rating_builds();
CREATE FUNCTION track_projection_build_owner() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE ids TEXT[];
BEGIN
  IF TG_OP<>'INSERT' THEN ids=array_append(ids,OLD.build_id); END IF;
  IF TG_OP<>'DELETE' THEN ids=array_append(ids,NEW.build_id); END IF;
  PERFORM bump_player_import_versions(ARRAY(SELECT DISTINCT player_id FROM builds WHERE id=ANY(ids)),false);
  RETURN NULL;
END $$;
CREATE TRIGGER build_owner_projection_change AFTER INSERT OR UPDATE OR DELETE ON build_gear
  FOR EACH ROW EXECUTE FUNCTION track_projection_build_owner();

-- Existing players need explicit events too; an empty outbox cannot imply that
-- a newly introduced consumer already has the pre-migration source state.
DO $$ DECLARE stamp RECORD;
BEGIN
  FOR stamp IN SELECT * FROM player_import_versions ORDER BY player_id LOOP
    PERFORM enqueue_core_projection_event(stamp.player_id,stamp.epoch,stamp.source_revision,'changed');
  END LOOP;
END $$;

COMMIT;

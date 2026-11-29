BEGIN;
-- Local derived state: never publish this schema through logical replication.
CREATE SCHEMA ranking;
CREATE SCHEMA ranking_read;
CREATE TABLE ranking.generations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scoring_fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('building','active','retired')),
  scan_after TEXT,
  scan_complete BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  activated_at TIMESTAMPTZ(3)
);
CREATE UNIQUE INDEX ranking_one_building_generation ON ranking.generations(state) WHERE state='building';
CREATE UNIQUE INDEX ranking_one_active_generation ON ranking.generations(state) WHERE state='active';
CREATE TABLE ranking.control (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  active_generation UUID REFERENCES ranking.generations(id) ON DELETE RESTRICT,
  revision BIGINT NOT NULL DEFAULT 0
);
INSERT INTO ranking.control(singleton) VALUES (true);
CREATE TABLE ranking.player_versions (
  generation UUID NOT NULL REFERENCES ranking.generations(id) ON DELETE CASCADE,
  player_id UUID NOT NULL,
  source_epoch UUID NOT NULL,
  source_revision BIGINT NOT NULL,
  deleted BOOLEAN NOT NULL,
  published_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(generation,player_id)
);
CREATE TABLE ranking.applied_events (
  event_id UUID PRIMARY KEY,
  consumer_id TEXT NOT NULL,
  generation UUID NOT NULL REFERENCES ranking.generations(id) ON DELETE RESTRICT,
  player_id UUID NOT NULL,
  source_epoch UUID NOT NULL,
  source_revision BIGINT NOT NULL,
  deleted BOOLEAN NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('applied','superseded')),
  acknowledged BOOLEAN NOT NULL DEFAULT false,
  committed_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ranking_pending_ack ON ranking.applied_events(committed_at) WHERE NOT acknowledged;
CREATE INDEX ranking_applied_generation ON ranking.applied_events(generation,event_id);
CREATE TABLE ranking.failures (
  generation UUID NOT NULL REFERENCES ranking.generations(id) ON DELETE CASCADE,
  player_id UUID NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts>0),
  retry_at TIMESTAMPTZ(3) NOT NULL,
  error TEXT NOT NULL,
  PRIMARY KEY(generation,player_id)
);
CREATE TABLE ranking.worker_status (
  consumer_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running','paused','stopped')),
  heartbeat_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  error TEXT
);

-- Code dictionaries are append-only and node-local. Codes come from generated
-- scoring output/source values; numeric IDs are never game facts or stable APIs.
CREATE TABLE ranking.codes (
  kind TEXT NOT NULL CHECK (kind IN ('track','slot','region')),
  id SMALLINT NOT NULL,
  code TEXT NOT NULL,
  PRIMARY KEY(kind,id), UNIQUE(kind,code)
);

-- Typed source snapshots keep existing API contracts and indexed text-ID joins.
-- Only the large score tables use native UUID/smallint storage. No source FK
-- points into this schema; generation replacement cannot delete Core data.
DO $$ DECLARE source_name TEXT; columns_sql TEXT;
BEGIN
  FOREACH source_name IN ARRAY ARRAY['players','gear_items','player_names','builds','build_gear'] LOOP
    EXECUTE format('CREATE TABLE ranking.%I AS TABLE public.%I WITH NO DATA',source_name,source_name);
    EXECUTE format('ALTER TABLE ranking.%I ADD COLUMN generation UUID NOT NULL REFERENCES ranking.generations(id) ON DELETE CASCADE',source_name);
    IF source_name='build_gear' THEN
      EXECUTE 'ALTER TABLE ranking.build_gear ADD PRIMARY KEY(generation,build_id,slot)';
    ELSE
      EXECUTE format('ALTER TABLE ranking.%I ADD PRIMARY KEY(generation,id)',source_name);
    END IF;
    SELECT string_agg(CASE WHEN source_name='players' AND a.attname='hidden' THEN '(r.hidden OR live.hidden) AS hidden'
      ELSE format('r.%I',a.attname) END,',' ORDER BY a.attnum) INTO columns_sql
      FROM pg_attribute a WHERE a.attrelid=format('public.%I',source_name)::regclass AND a.attnum>0 AND NOT a.attisdropped;
    EXECUTE format('CREATE VIEW ranking_read.%I AS SELECT %s FROM ranking.%I r JOIN ranking.control c ON c.singleton AND c.active_generation=r.generation %s',
      source_name,columns_sql,source_name,CASE WHEN source_name='players' THEN 'JOIN public.players live ON live.id=r.id' ELSE '' END);
  END LOOP;
END $$;
CREATE INDEX ranking_gear_owner ON ranking.gear_items(generation,player_id,slot,id);
CREATE INDEX ranking_gear_equipped ON ranking.gear_items(generation,player_id,equipped);
CREATE INDEX ranking_player_role ON ranking.players(generation,role_id);
CREATE INDEX ranking_player_uid ON ranking.players(generation,uid);
CREATE INDEX ranking_player_names ON ranking.player_names(generation,player_id);
CREATE INDEX ranking_current_build ON ranking.builds(generation,player_id,is_current);
CREATE INDEX ranking_build_gear_piece ON ranking.build_gear(generation,gear_item_id);

CREATE TABLE ranking.gear_scores (
  generation UUID NOT NULL REFERENCES ranking.generations(id) ON DELETE CASCADE,
  gear_item_id UUID NOT NULL,
  track SMALLINT NOT NULL,
  slot SMALLINT NOT NULL,
  region SMALLINT,
  score DOUBLE PRECISION NOT NULL,
  max_score DOUBLE PRECISION NOT NULL,
  source_track SMALLINT,
  updated_at TIMESTAMP(3) NOT NULL,
  PRIMARY KEY(generation,gear_item_id,track)
);
CREATE INDEX ranking_gear_global ON ranking.gear_scores(generation,track,score DESC,max_score DESC,gear_item_id);
CREATE INDEX ranking_gear_region ON ranking.gear_scores(generation,track,region,score DESC,max_score DESC,gear_item_id);
CREATE INDEX ranking_gear_slot ON ranking.gear_scores(generation,track,slot,region,score DESC,max_score DESC,gear_item_id);
CREATE TABLE ranking.player_scores (
  generation UUID NOT NULL REFERENCES ranking.generations(id) ON DELETE CASCADE,
  player_id UUID NOT NULL,
  track SMALLINT NOT NULL,
  region SMALLINT,
  build_id UUID,
  score DOUBLE PRECISION NOT NULL,
  max_score DOUBLE PRECISION NOT NULL,
  source_track SMALLINT,
  gear_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  updated_at TIMESTAMP(3) NOT NULL,
  PRIMARY KEY(generation,player_id,track)
);
CREATE INDEX ranking_player_global ON ranking.player_scores(generation,track,score DESC,max_score DESC,player_id);
CREATE INDEX ranking_player_region ON ranking.player_scores(generation,track,region,score DESC,max_score DESC,player_id);
CREATE INDEX ranking_player_nonempty ON ranking.player_scores(generation,track,region,player_id) WHERE cardinality(gear_ids)>0;

CREATE VIEW ranking_read.gear_scores AS
  SELECT s.gear_item_id::TEXT AS gear_item_id,t.code AS track,sl.code AS slot,r.code AS region,
    s.score,s.max_score,st.code AS source_track,s.updated_at
  FROM ranking.gear_scores s JOIN ranking.control c ON c.singleton AND c.active_generation=s.generation
  JOIN ranking.codes t ON t.kind='track' AND t.id=s.track
  JOIN ranking.codes sl ON sl.kind='slot' AND sl.id=s.slot
  LEFT JOIN ranking.codes r ON r.kind='region' AND r.id=s.region
  LEFT JOIN ranking.codes st ON st.kind='track' AND st.id=s.source_track;
CREATE VIEW ranking_read.player_scores AS
  SELECT s.player_id::TEXT AS player_id,t.code AS track,r.code AS region,s.build_id::TEXT AS build_id,
    s.score,s.max_score,st.code AS source_track,s.gear_ids::TEXT[] AS gear_ids,s.updated_at
  FROM ranking.player_scores s JOIN ranking.control c ON c.singleton AND c.active_generation=s.generation
  JOIN ranking.codes t ON t.kind='track' AND t.id=s.track
  LEFT JOIN ranking.codes r ON r.kind='region' AND r.id=s.region
  LEFT JOIN ranking.codes st ON st.kind='track' AND st.id=s.source_track;

COMMIT;

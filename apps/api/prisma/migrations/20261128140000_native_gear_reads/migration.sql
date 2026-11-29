BEGIN;
-- Keep the active-generation and restricted-view boundary while exposing native
-- keys to parameterized SQL. Text decoding remains an API presentation concern.
CREATE VIEW ranking_read.codes AS SELECT kind,id,code FROM ranking.codes;
CREATE VIEW ranking_read.native_gear_scores AS
  SELECT s.gear_item_id,s.track,s.slot,s.region,s.score,s.max_score,s.source_track,s.updated_at
  FROM ranking.gear_scores s
  WHERE s.generation=(SELECT active_generation FROM ranking.control WHERE singleton);

-- Counts need identity and owner, rather than the wide JSON equipment payload.
CREATE INDEX ranking_gear_identity_owner ON ranking.gear_items(generation,id) INCLUDE(player_id);
COMMIT;

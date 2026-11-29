BEGIN;
-- Preserve the restricted active-generation boundary, filtering UUID arrays and
-- ordering UUID keys before decoding only the selected page for the API.
CREATE VIEW ranking_read.native_player_scores AS
  SELECT s.player_id,s.track,s.region,s.build_id,s.score,s.max_score,s.source_track,s.gear_ids,s.updated_at
  FROM ranking.player_scores s
  WHERE s.generation=(SELECT active_generation FROM ranking.control WHERE singleton);
COMMIT;

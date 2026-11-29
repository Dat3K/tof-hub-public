BEGIN;

-- A join to the singleton control row hides the generation constant from the
-- planner. In paged public reads that can force a full scan/sort for every page.
-- An uncorrelated scalar lookup becomes an InitPlan parameter, allowing the
-- existing (generation, ...) indexes to bound the read. The caller's MVCC
-- snapshot still pins the generation, including repeatable-read page scans.
-- Replace views in place to retain their restricted reader grants and columns.
DO $$ DECLARE source_name TEXT; columns_sql TEXT;
BEGIN
  FOREACH source_name IN ARRAY ARRAY['players','gear_items','player_names','builds','build_gear'] LOOP
    SELECT string_agg(CASE WHEN source_name='players' AND a.attname='hidden' THEN '(r.hidden OR live.hidden) AS hidden'
      ELSE format('r.%I',a.attname) END,',' ORDER BY a.attnum) INTO columns_sql
      FROM pg_attribute a WHERE a.attrelid=format('ranking_read.%I',source_name)::regclass AND a.attnum>0 AND NOT a.attisdropped;
    EXECUTE format('CREATE OR REPLACE VIEW ranking_read.%I AS SELECT %s FROM ranking.%I r %s WHERE r.generation=(SELECT active_generation FROM ranking.control WHERE singleton)',
      source_name,columns_sql,source_name,CASE WHEN source_name='players' THEN 'JOIN public.players live ON live.id=r.id' ELSE '' END);
  END LOOP;
END $$;

CREATE OR REPLACE VIEW ranking_read.gear_scores AS
  SELECT s.gear_item_id::TEXT AS gear_item_id,t.code AS track,sl.code AS slot,r.code AS region,
    s.score,s.max_score,st.code AS source_track,s.updated_at
  FROM ranking.gear_scores s
  JOIN ranking.codes t ON t.kind='track' AND t.id=s.track
  JOIN ranking.codes sl ON sl.kind='slot' AND sl.id=s.slot
  LEFT JOIN ranking.codes r ON r.kind='region' AND r.id=s.region
  LEFT JOIN ranking.codes st ON st.kind='track' AND st.id=s.source_track
  WHERE s.generation=(SELECT active_generation FROM ranking.control WHERE singleton);

CREATE OR REPLACE VIEW ranking_read.player_scores AS
  SELECT s.player_id::TEXT AS player_id,t.code AS track,r.code AS region,s.build_id::TEXT AS build_id,
    s.score,s.max_score,st.code AS source_track,s.gear_ids::TEXT[] AS gear_ids,s.updated_at
  FROM ranking.player_scores s
  JOIN ranking.codes t ON t.kind='track' AND t.id=s.track
  LEFT JOIN ranking.codes r ON r.kind='region' AND r.id=s.region
  LEFT JOIN ranking.codes st ON st.kind='track' AND st.id=s.source_track
  WHERE s.generation=(SELECT active_generation FROM ranking.control WHERE singleton);

COMMIT;

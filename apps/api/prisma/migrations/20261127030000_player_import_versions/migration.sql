BEGIN;

CREATE TABLE player_import_versions (
  player_id TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE ON UPDATE CASCADE,
  epoch UUID NOT NULL DEFAULT gen_random_uuid(),
  source_revision BIGINT NOT NULL DEFAULT 0,
  projection_revision BIGINT NOT NULL DEFAULT 0
);
INSERT INTO player_import_versions(player_id) SELECT id FROM players;

-- These stamps also fence legacy writers and maintenance SQL. They are not
-- outbox acknowledgements or evidence that another node applied a projection.
CREATE FUNCTION bump_player_import_versions(ids TEXT[], projection BOOLEAN) RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO player_import_versions(player_id,source_revision,projection_revision)
    SELECT id, CASE WHEN projection THEN 0 ELSE 1 END, CASE WHEN projection THEN 1 ELSE 0 END
    FROM players WHERE id=ANY(ids) ORDER BY id
  ON CONFLICT (player_id) DO UPDATE SET
    source_revision=player_import_versions.source_revision+CASE WHEN projection THEN 0 ELSE 1 END,
    projection_revision=player_import_versions.projection_revision+CASE WHEN projection THEN 1 ELSE 0 END;
END $$;

CREATE FUNCTION track_player_import_source() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE ids TEXT[]; old_id TEXT; new_id TEXT;
BEGIN
  IF TG_TABLE_NAME='players' THEN
    IF TG_OP<>'INSERT' THEN old_id=OLD.id; END IF;
    IF TG_OP<>'DELETE' THEN new_id=NEW.id; END IF;
    ids=ARRAY[old_id,new_id];
  ELSIF TG_TABLE_NAME='gear_items' THEN
    IF TG_OP<>'INSERT' THEN old_id=OLD.player_id; END IF;
    IF TG_OP<>'DELETE' THEN new_id=NEW.player_id; END IF;
    ids=ARRAY[old_id,new_id];
  ELSIF TG_TABLE_NAME='builds' THEN
    IF TG_OP<>'INSERT' THEN old_id=OLD.id; ids=array_append(ids,OLD.player_id); END IF;
    IF TG_OP<>'DELETE' THEN new_id=NEW.id; ids=array_append(ids,NEW.player_id); END IF;
    -- Current-build pins are queried by gear owner, including historical cross-player links.
    ids=ids||ARRAY(SELECT DISTINCT g.player_id FROM build_gear b JOIN gear_items g ON g.id=b.gear_item_id
      WHERE b.build_id=ANY(ARRAY[old_id,new_id]));
  ELSIF TG_TABLE_NAME='build_gear' THEN
    IF TG_OP<>'INSERT' THEN old_id=OLD.gear_item_id; END IF;
    IF TG_OP<>'DELETE' THEN new_id=NEW.gear_item_id; END IF;
    ids=ARRAY(SELECT DISTINCT player_id FROM gear_items WHERE id=ANY(ARRAY[old_id,new_id]));
  END IF;
  PERFORM bump_player_import_versions(ids,false);
  RETURN NULL;
END $$;

CREATE TRIGGER player_import_source AFTER INSERT OR UPDATE OR DELETE ON players
  FOR EACH ROW EXECUTE FUNCTION track_player_import_source();
CREATE TRIGGER gear_import_source AFTER INSERT OR UPDATE OR DELETE ON gear_items
  FOR EACH ROW EXECUTE FUNCTION track_player_import_source();
CREATE TRIGGER build_import_source AFTER INSERT OR UPDATE OR DELETE ON builds
  FOR EACH ROW EXECUTE FUNCTION track_player_import_source();
CREATE TRIGGER build_gear_import_source AFTER INSERT OR UPDATE OR DELETE ON build_gear
  FOR EACH ROW EXECUTE FUNCTION track_player_import_source();

-- Existing scores participate in backpack selection and pruning until the local
-- projection cutover. Bump once per affected player/statement, never per score row.
CREATE FUNCTION track_player_import_projection() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE ids TEXT[];
BEGIN
  IF TG_TABLE_NAME='gear_scores' THEN
    IF TG_OP='INSERT' THEN
      SELECT array_agg(DISTINCT g.player_id) INTO ids FROM import_new_rows r JOIN gear_items g ON g.id=r.gear_item_id;
    ELSIF TG_OP='DELETE' THEN
      SELECT array_agg(DISTINCT g.player_id) INTO ids FROM import_old_rows r JOIN gear_items g ON g.id=r.gear_item_id;
    ELSE
      SELECT array_agg(DISTINCT g.player_id) INTO ids FROM
        (SELECT gear_item_id FROM import_new_rows UNION SELECT gear_item_id FROM import_old_rows) r
        JOIN gear_items g ON g.id=r.gear_item_id;
    END IF;
  ELSE
    IF TG_OP='INSERT' THEN SELECT array_agg(DISTINCT player_id) INTO ids FROM import_new_rows;
    ELSIF TG_OP='DELETE' THEN SELECT array_agg(DISTINCT player_id) INTO ids FROM import_old_rows;
    ELSE SELECT array_agg(DISTINCT player_id) INTO ids FROM
      (SELECT player_id FROM import_new_rows UNION SELECT player_id FROM import_old_rows) r;
    END IF;
  END IF;
  PERFORM bump_player_import_versions(ids,true);
  RETURN NULL;
END $$;

CREATE TRIGGER gear_import_projection_insert AFTER INSERT ON gear_scores
  REFERENCING NEW TABLE AS import_new_rows FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_projection();
CREATE TRIGGER gear_import_projection_update AFTER UPDATE ON gear_scores
  REFERENCING OLD TABLE AS import_old_rows NEW TABLE AS import_new_rows FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_projection();
CREATE TRIGGER gear_import_projection_delete AFTER DELETE ON gear_scores
  REFERENCING OLD TABLE AS import_old_rows FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_projection();
CREATE TRIGGER player_import_projection_insert AFTER INSERT ON player_scores
  REFERENCING NEW TABLE AS import_new_rows FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_projection();
CREATE TRIGGER player_import_projection_update AFTER UPDATE ON player_scores
  REFERENCING OLD TABLE AS import_old_rows NEW TABLE AS import_new_rows FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_projection();
CREATE TRIGGER player_import_projection_delete AFTER DELETE ON player_scores
  REFERENCING OLD TABLE AS import_old_rows FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_projection();

CREATE FUNCTION track_player_import_truncate() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  PERFORM bump_player_import_versions(ARRAY(SELECT id FROM players),TG_TABLE_NAME IN ('gear_scores','player_scores'));
  RETURN NULL;
END $$;
CREATE TRIGGER gear_import_truncate AFTER TRUNCATE ON gear_items FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_truncate();
CREATE TRIGGER build_import_truncate AFTER TRUNCATE ON builds FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_truncate();
CREATE TRIGGER build_gear_import_truncate AFTER TRUNCATE ON build_gear FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_truncate();
CREATE TRIGGER gear_score_import_truncate AFTER TRUNCATE ON gear_scores FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_truncate();
CREATE TRIGGER player_score_import_truncate AFTER TRUNCATE ON player_scores FOR EACH STATEMENT EXECUTE FUNCTION track_player_import_truncate();

COMMIT;

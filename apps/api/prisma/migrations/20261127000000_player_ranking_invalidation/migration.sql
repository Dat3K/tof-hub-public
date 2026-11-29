-- Player removal and visibility can also be changed by SQL maintenance, outside the repository.
-- Keep their revision publication in the same transaction as the change.
CREATE FUNCTION publish_player_ranking_revision() RETURNS trigger
LANGUAGE plpgsql
SET search_path FROM CURRENT
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM deleted_players) THEN
      RETURN NULL;
    END IF;
  END IF;
  INSERT INTO scoring_revisions (id, fingerprint, updated_at)
  VALUES ('ranking:players', '1', NOW())
  ON CONFLICT (id) DO UPDATE
  SET fingerprint = (scoring_revisions.fingerprint::bigint + 1)::text,
      updated_at = NOW();
  RETURN NULL;
END;
$$;

CREATE TRIGGER players_ranking_visibility_revision
AFTER UPDATE OF hidden ON players
FOR EACH ROW WHEN (OLD.hidden IS DISTINCT FROM NEW.hidden)
EXECUTE FUNCTION publish_player_ranking_revision();

CREATE TRIGGER players_ranking_delete_revision
AFTER DELETE ON players
REFERENCING OLD TABLE AS deleted_players
FOR EACH STATEMENT EXECUTE FUNCTION publish_player_ranking_revision();

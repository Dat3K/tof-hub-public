BEGIN;
-- Cascaded TRUNCATE runs all BEFORE triggers before removing rows. A build's
-- capture-attribution cleanup must not overwrite a player's deletion event
-- with a later "changed" event while those soon-to-be-truncated rows still exist.
CREATE FUNCTION fence_projection_player_truncate() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('tof.projection_truncating_players',CASE WHEN TG_WHEN='BEFORE' THEN 'true' ELSE 'false' END,true);
  RETURN NULL;
END $$;
CREATE TRIGGER aaa_projection_player_truncate BEFORE TRUNCATE ON players
  FOR EACH STATEMENT EXECUTE FUNCTION fence_projection_player_truncate();
CREATE TRIGGER zzz_projection_player_truncate AFTER TRUNCATE ON players
  FOR EACH STATEMENT EXECUTE FUNCTION fence_projection_player_truncate();

CREATE OR REPLACE FUNCTION enqueue_core_projection_event(p_id TEXT,p_epoch UUID,p_revision BIGINT,p_kind TEXT) RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (SELECT enabled FROM core_projection_budget WHERE singleton) THEN RETURN; END IF;
  IF p_kind='changed' AND current_setting('tof.projection_truncating_players',true)='true' THEN RETURN; END IF;
  INSERT INTO core_projection_events(player_id,source_epoch,source_revision,kind,scoring_fingerprint)
  VALUES (p_id,p_epoch,p_revision,p_kind,NULLIF(current_setting('tof.import_scoring',true),''))
  ON CONFLICT(transaction_id,player_id) DO UPDATE SET
    source_epoch=EXCLUDED.source_epoch,source_revision=EXCLUDED.source_revision,
    kind=EXCLUDED.kind,scoring_fingerprint=EXCLUDED.scoring_fingerprint;
END $$;
COMMIT;

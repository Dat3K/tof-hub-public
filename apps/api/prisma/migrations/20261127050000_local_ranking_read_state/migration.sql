BEGIN;
-- Views are selected through the restricted reader login. No source identifiers,
-- private ledgers, payloads, role names or connection addresses are exposed.
CREATE VIEW ranking_read.cache_revision AS
SELECT c.active_generation AS generation,c.revision,
  coalesce((SELECT s.fingerprint FROM public.scoring_revisions s WHERE s.id='ranking:players'),'0') AS "coreRevision"
FROM ranking.control c WHERE c.singleton;

CREATE VIEW ranking_read.projection_status AS
SELECT c.active_generation AS generation,g.scoring_fingerprint AS fingerprint,
  EXISTS(SELECT 1 FROM ranking.generations b WHERE b.state='building') AS rebuilding,
  ((SELECT count(*) FROM public.player_import_versions v WHERE NOT EXISTS
    (SELECT 1 FROM ranking.player_versions r WHERE r.generation=c.active_generation AND r.player_id=v.player_id::uuid
      AND r.source_epoch=v.epoch AND r.source_revision=v.source_revision AND NOT r.deleted))+
   (SELECT count(*) FROM ranking.player_versions r WHERE r.generation=c.active_generation AND NOT r.deleted
      AND NOT EXISTS(SELECT 1 FROM public.players p WHERE p.id=r.player_id::text)))::int AS pending,
  EXISTS(SELECT 1 FROM ranking.worker_status w WHERE w.fingerprint=g.scoring_fingerprint AND w.state='running'
    AND w.heartbeat_at>clock_timestamp()-interval '90 seconds') AS "workerAlive",
  coalesce((SELECT b.enabled FROM public.core_projection_budget b WHERE b.singleton),false) AS "captureEnabled",
  (SELECT max(r.published_at) FROM ranking.player_versions r WHERE r.generation=c.active_generation) AS "updatedAt"
FROM ranking.control c LEFT JOIN ranking.generations g ON g.id=c.active_generation WHERE c.singleton;
COMMIT;

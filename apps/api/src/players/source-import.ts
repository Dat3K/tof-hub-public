import {Prisma} from '@prisma/client';
import {ServiceUnavailableException} from '@nestjs/common';
import type {JobUnit} from '../database/job-unit';
import {JobUnitMismatchError} from '../database/job-unit';
import {projectionFingerprint} from '../ranking/projection/projection-config';
import {withBestTracks} from '../ranking/best-tracks';
import {loadScoringCatalog,type ScoringCatalog} from './scoring-catalog';
import type {TrackScore} from './player-store.repository';

export function importWriteMode(env:NodeJS.ProcessEnv=process.env):'legacy'|'source' {
  const mode=env.PLAYER_IMPORT_WRITE_MODE??'legacy';
  if(mode!=='legacy'&&mode!=='source')throw new Error('PLAYER_IMPORT_WRITE_MODE must be legacy or source');
  return mode;
}
export function importProjectionFingerprint(catalog?:ScoringCatalog|null):string|undefined {
  if(importWriteMode()==='legacy')return undefined;
  if(process.env.RANKING_READ_MODE!=='local')throw new Error('Source imports require local ranking reads');
  const scoring=catalog??loadScoringCatalog();
  if(!scoring)throw new Error('Source imports require the generated scoring catalog');
  return projectionFingerprint(scoring);
}

/** Attribution is source data. Ratings and chosen gear remain local projections. */
export async function saveSourceAttribution(tx:Prisma.TransactionClient,playerId:string,buildId:string|null,scores:TrackScore[]) {
  const previous=await tx.playerRatingSource.findUnique({where:{playerId}});
  const known=(previous?.buildByTrack??{}) as Record<string,string|null>;
  const captures=[...new Set(Object.values(known).filter((id):id is string=>!!id))];
  const next={...known};
  for(const score of withBestTracks(scores)) {
    if(buildId)next[score.track]=buildId;
    else if(!(score.track in next)) {
      if(captures.length>1)throw new ServiceUnavailableException('Historical capture attribution requires reconciliation');
      next[score.track]=captures[0]??null;
    }
  }
  if(JSON.stringify(known)!==JSON.stringify(next))await tx.playerRatingSource.upsert({where:{playerId},
    create:{playerId,buildByTrack:next},update:{buildByTrack:next}});
}

/** Runs inside the same fenced source/unit transaction, including no-op duplicates. */
export async function retainProjectionRequirement(tx:Prisma.TransactionClient,unit:JobUnit,playerId:string) {
  if(!unit.projectionFingerprint)throw new JobUnitMismatchError();
  const [budget]=await tx.$queryRaw<{enabled:boolean}[]>`SELECT enabled FROM core_projection_budget WHERE singleton`;
  if(!budget?.enabled)throw new ServiceUnavailableException('Source imports require enabled projection capture');
  await tx.$executeRaw`SELECT set_config('tof.import_scoring',${unit.projectionFingerprint},true)`;
  const changed=await tx.$executeRaw`SELECT enqueue_core_projection_event(v.player_id,v.epoch,v.source_revision,'changed')
    FROM player_import_versions v WHERE v.player_id=${playerId}`;
  if(changed!==1)throw new JobUnitMismatchError();
  const retained=await tx.$executeRaw`INSERT INTO queue_projection_requirements(job_id,event_id)
    SELECT j.id,e.id FROM queue_jobs j JOIN core_projection_events e ON e.player_id=${playerId} AND e.transaction_id=txid_current()
    WHERE j.id=${unit.lease.jobId} AND j.projection_fingerprint=${unit.projectionFingerprint}
    ON CONFLICT(job_id,event_id) DO UPDATE SET event_id=EXCLUDED.event_id`;
  if(retained!==1)throw new JobUnitMismatchError();
}

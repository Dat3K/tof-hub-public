import {createHash} from 'node:crypto';
import {readFileSync,existsSync} from 'node:fs';
import path from 'node:path';
import type {ScoringCatalog} from '../../players/scoring-catalog';
import {runtimeScoringSources,scoringFingerprint} from '../../players/scoring-revision';

export function projectionInteger(env:NodeJS.ProcessEnv,name:string,fallback:number,min:number,max:number) {
  const raw=env[name]??String(fallback);
  if(!/^\d+$/.test(raw))throw new Error(`Invalid ${name}`);
  const value=Number(raw);
  if(!Number.isSafeInteger(value)||value<min||value>max)throw new Error(`Invalid ${name}`);
  return value;
}

export function projectionConfig(env:NodeJS.ProcessEnv=process.env) {
  if(env.RANKING_COMPUTE_ROLE==='gateway'&&env.PROJECTION_ALLOW_PRIMARY!=='true')throw new Error('Primary gateway projection calculation is disabled; use the compute subscriber or the explicit primary override');
  const consumerId=env.PROJECTION_CONSUMER_ID;
  if(!consumerId||!/^[a-z][a-z0-9_-]{0,63}$/.test(consumerId))throw new Error('Set PROJECTION_CONSUMER_ID to a registered consumer');
  const localUrl=env.LOCAL_DATABASE_URL??env.DATABASE_URL;
  const primaryUrl=env.CORE_DATABASE_URL??env.DATABASE_URL;
  if(!localUrl||!primaryUrl)throw new Error('Set LOCAL_DATABASE_URL and CORE_DATABASE_URL');
  const replicaContract=env.PROJECTION_REPLICA_CONTRACT;
  if(replicaContract&&!/^[a-f0-9]{64}$/.test(replicaContract))throw new Error('Invalid PROJECTION_REPLICA_CONTRACT');
  return {consumerId,localUrl,primaryUrl,
    replicaContract,
    diskPath:env.PROJECTION_DISK_PATH??'/app/.data',
    minimumFreeBytes:projectionInteger(env,'PROJECTION_MIN_FREE_MIB',768,128,1_000_000)*1024*1024,
    maximumSchemaBytes:projectionInteger(env,'PROJECTION_MAX_SCHEMA_MIB',1536,64,1_000_000)*1024*1024,
    pauseMs:projectionInteger(env,'PROJECTION_PAUSE_MS',250,10,60_000),
    events:projectionInteger(env,'PROJECTION_EVENT_BATCH',1,1,20),
    scan:projectionInteger(env,'PROJECTION_SCAN_BATCH',1,1,20),
    cleanupCore:env.PROJECTION_CLEANUP_CORE==='true'};
}

/** Materialization changes also invalidate a generation, independently of math. */
export function projectionFingerprint(catalog:ScoringCatalog) {
  // The coordinator commits source plans but does not read/score projections.
  // Keep the repository: its row conversion is used by the projection reader.
  const sources=runtimeScoringSources().filter(source=>source.name!=='api/prisma-player-import');
  const hash=createHash('sha256').update('tof-local-projection-v2\0').update(scoringFingerprint(catalog,sources));
  for(const name of ['projection-source','local-projection-writer']) {
    const base=path.join(__dirname,name),file=existsSync(base+'.js')?base+'.js':base+'.ts';
    hash.update('\0'+name+'\0').update(readFileSync(file));
  }
  return hash.digest('hex');
}

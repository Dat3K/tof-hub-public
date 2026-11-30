import {afterEach,expect,it,vi} from 'vitest';
import {LocalRankingReadService} from './local-ranking-read.service';
vi.mock('../../players/scoring-catalog',()=>({loadScoringCatalog:()=>({})}));
vi.mock('./projection-config',()=>({projectionFingerprint:()=> 'a'.repeat(64)}));
afterEach(()=>vi.unstubAllEnvs());
it.each([{age:5,contract:'b',ready:true},{age:31,contract:'b',ready:false},{age:5,contract:'c',ready:false}])('checks secondary source freshness/contract on a primary gateway: %j',async({age,contract,ready})=>{
  vi.stubEnv('DATABASE_ROLE','primary');vi.stubEnv('RANKING_READ_SOURCE','secondary');vi.stubEnv('PROJECTION_REPLICA_CONTRACT','b'.repeat(64));
  const tx={$queryRaw:vi.fn().mockResolvedValueOnce([{fingerprint:'a'.repeat(64),rebuilding:false,workerAlive:true,captureEnabled:true,pending:0}])
    .mockResolvedValueOnce([{generation:'fixture'}]).mockResolvedValueOnce([{ready:true,contract:contract.repeat(64),age_seconds:age}])};
  const service=new LocalRankingReadService({snapshot:async(work:(client:unknown)=>unknown)=>work(tx)} as never);
  expect((await service.readiness()).ready).toBe(ready);expect(tx.$queryRaw).toHaveBeenCalledTimes(3);
});

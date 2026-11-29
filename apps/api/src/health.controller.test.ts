// @vitest-environment node
import {afterEach,describe,expect,it,vi} from 'vitest';
import type {PrismaClient} from '@prisma/client';
import {HealthController} from './health.controller';
import type {LocalRankingReadService} from './ranking/projection/local-ranking-read.service';

afterEach(()=>vi.unstubAllEnvs());

describe('private node readiness',()=>{
  it('keeps operational state behind the existing administration credential',async()=>{
    vi.stubEnv('RANKING_CACHE_STATUS_KEY','fixture-key');
    const controller=new HealthController();
    expect(controller.status()).toEqual({status:'ok',service:'api'});
    await expect(controller.readiness()).rejects.toThrow('restricted');
    await expect(controller.readiness('wrong-key')).rejects.toThrow('restricted');
  });
  it('separates usable local reads from unavailable authoritative writes',async()=>{
    vi.stubEnv('RANKING_CACHE_STATUS_KEY','fixture-key');
    vi.stubEnv('APP_RELEASE','r-fixture');
    vi.stubEnv('PROJECTION_CONSUMER_ID','worker');
    const local={readiness:async()=>({ready:true})} as LocalRankingReadService;
    const core={$transaction:async()=>{throw new Error('Unavailable Core');}} as unknown as PrismaClient;
    const controller=new HealthController(core,local);
    expect(await controller.readiness('fixture-key')).toMatchObject({readReady:true,writeReady:false,coreReachable:false,release:'r-fixture'});
    vi.stubEnv('APP_RELEASE','');
    expect((await controller.readiness('fixture-key')).readReady).toBe(false);
  });
});

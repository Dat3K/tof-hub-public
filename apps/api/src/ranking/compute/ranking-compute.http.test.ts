// @vitest-environment node
import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {NestFactory} from '@nestjs/core';
import {afterEach,expect,it,vi} from 'vitest';
import {RankingService} from '../ranking.service';
import {RankingGatewayService} from './ranking-gateway.service';
import {RankingComputeController} from './ranking-compute.controller';
import {RankingCacheController} from './ranking-cache.controller';
import {RankingComputeClient} from './ranking-compute-client';
import {COMPUTE_PROTOCOL} from './compute-contract';

const version={consumer:'worker',release:'http-test',fingerprint:'a'.repeat(64),
  generation:'a3d96c1f-f0dd-467e-9299-2ed6ff8dbd68',revision:'3',coreRevision:'2'};
// Vitest's transformer does not emit TypeScript constructor metadata.
Reflect.defineMetadata('design:paramtypes',[RankingService],RankingComputeController);
Reflect.defineMetadata('design:paramtypes',[RankingGatewayService],RankingCacheController);
@Module({controllers:[RankingComputeController,RankingCacheController],providers:[
  {provide:RankingService,useValue:{computeBoard:async()=>({protocol:COMPUTE_PROTOCOL,board:'players',version,result:{available:true,entries:[],total:0}})}},
  {provide:RankingGatewayService,useValue:{enabled:true,warm:async()=>({accepted:true})}},
]})
class TransportModule {}

afterEach(()=>vi.unstubAllEnvs());
it('serves both POST contracts with the success status required by the real clients',async()=>{
  vi.stubEnv('RANKING_COMPUTE_SERVER_ENABLED','true');vi.stubEnv('RANKING_COMPUTE_SECRET','s'.repeat(32));
  vi.stubEnv('RANKING_REMOTE_COMPUTE_ENABLED','true');vi.stubEnv('APP_RELEASE',version.release);vi.stubEnv('API_PREFIX','api/v1');
  const app=await NestFactory.create(TransportModule,{logger:false,abortOnError:false});
  let client:RankingComputeClient|undefined,publisher:RankingComputeClient|undefined;
  try {
    app.setGlobalPrefix('api/v1');await app.listen(0,'127.0.0.1');
    const origin=await app.getUrl();vi.stubEnv('RANKING_COMPUTE_ORIGIN',origin);
    client=new RankingComputeClient({expectedFingerprint:version.fingerprint} as never);
    const query={track:'all',role:'dps' as const,limit:50};
    expect(await client.compute('players',query,version)).toMatchObject({result:{available:true,total:0}});
    vi.stubEnv('RANKING_REMOTE_COMPUTE_ENABLED','false');vi.stubEnv('RANKING_CACHE_PUBLISH_ENABLED','true');
    vi.stubEnv('RANKING_CACHE_GATEWAY_ORIGIN',origin);
    publisher=new RankingComputeClient({expectedFingerprint:version.fingerprint} as never);
    expect(await publisher.warm('players',query,version)).toBe('accepted');
    expect(client.getMetrics().failures).toBe(0);expect(publisher.getMetrics().failures).toBe(0);
  } finally {client?.onModuleDestroy();publisher?.onModuleDestroy();await app.close();}
});

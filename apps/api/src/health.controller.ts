import {Controller,ForbiddenException,Get,Header,Headers,Inject,Optional} from '@nestjs/common';
import type {PrismaClient} from '@prisma/client';
import {PRISMA} from './database/database.module';
import {checkAdminKey} from './security/admin-key';
import {LocalRankingReadService} from './ranking/projection/local-ranking-read.service';
import {ImportCoreClient} from './players/import-core-client';

@Controller("health")
export class HealthController {
  constructor(@Optional() @Inject(PRISMA) private readonly prisma:PrismaClient|null=null,
    @Optional() @Inject(LocalRankingReadService) private readonly localRead:LocalRankingReadService|null=null,
    @Optional() @Inject(ImportCoreClient) private readonly importCore:ImportCoreClient|null=null) {}
  @Get()
  status() {
    return { status: "ok", service: "api" };
  }
  @Get('readiness') @Header('Cache-Control','no-store')
  async readiness(@Headers('x-admin-key') key?:string) {
    if(!checkAdminKey(key,process.env.RANKING_CACHE_STATUS_KEY))throw new ForbiddenException('Readiness is restricted');
    const [projection,coreReachable]=await Promise.all([
      this.localRead?.readiness().catch(()=>({ready:false,reason:'LocalReadUnavailable'}))??{ready:false,reason:'LocalReadsDisabled'},
      this.prisma?.$transaction(tx=>tx.$queryRaw`SELECT 1`,{timeout:3_000,maxWait:1_000}).then(()=>true,()=>false)??false,
    ]);
    const release=process.env.APP_RELEASE??null,consumer=process.env.PROJECTION_CONSUMER_ID??null;
    const identified=!!release&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}$/.test(release)&&!!consumer&&/^[a-z][a-z0-9_-]{0,63}$/.test(consumer);
    return {protocol:'tof-node-readiness-v1',release,consumer,compute:{role:process.env.RANKING_COMPUTE_ROLE??'standalone',protocol:'tof-ranking-compute-v1'},readReady:identified&&projection.ready,
      writeReady:identified&&coreReachable&&process.env.QUEUE_ADMISSION_ENABLED!=='false',coreReachable,projection,
      importCore:this.importCore?.getMetrics()??{enabled:false}};
  }
}

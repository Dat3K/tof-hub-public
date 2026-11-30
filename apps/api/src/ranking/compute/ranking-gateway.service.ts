import {Inject,Injectable,Optional,ServiceUnavailableException,type OnApplicationBootstrap,type OnModuleDestroy} from '@nestjs/common';
import type {PrismaClient} from '@prisma/client';
import {createHash} from 'node:crypto';
import {PRISMA} from '../../database/database.module';
import {RankingCacheService,type CachedBoard,type CachedRanking} from '../cache/ranking-cache.service';
import {LocalRankingReadService} from '../projection/local-ranking-read.service';
import {projectionInteger} from '../projection/projection-config';
import type {RankingQuery,PlayerTopEntry,GearTopEntry} from '../ranking.service';
import {RankingComputeClient} from './ranking-compute-client';
import {ComputeLimiter} from './compute-limiter';
import {computeVersionKey,snapshotAtLeast,type ComputeVersion,type ComputeResponse} from './compute-contract';

type Authority={consumer:string;generation:string;fingerprint:string;coreRevision:string;pioneerRevision:string;completionRevision:string};
@Injectable()
export class RankingGatewayService implements OnApplicationBootstrap,OnModuleDestroy {
  readonly enabled=process.env.RANKING_COMPUTE_ROLE==='gateway';
  private selected:ComputeVersion|null=null;
  private localSelected:ComputeVersion|null=null;
  private timer:NodeJS.Timeout|null=null;
  private refreshing:Promise<void>|null=null;
  private readonly fallback=new ComputeLimiter(projectionInteger(process.env,'RANKING_LOCAL_COMPUTE_CONCURRENCY',1,1,8));
  private readonly fallbackFlights=new Map<string,Promise<CachedRanking<unknown>>>();
  private readonly metrics={remote:0,local:0,fallbacks:0,unavailable:0,warmed:0};
  constructor(@Inject(RankingCacheService) private readonly cache:RankingCacheService,
    @Inject(RankingComputeClient) private readonly client:RankingComputeClient,
    @Optional() @Inject(PRISMA) private readonly core:PrismaClient|null=null,
    @Optional() @Inject(LocalRankingReadService) private readonly local:LocalRankingReadService|null=null) {
    if(!['standalone','gateway','compute'].includes(process.env.RANKING_COMPUTE_ROLE??'standalone'))throw new Error('Invalid ranking compute role');
    if(this.enabled&&process.env.DATABASE_ROLE==='subscriber')throw new Error('Gateway must use authoritative Core');
  }
  onApplicationBootstrap() {
    if(!this.enabled)return;
    void this.refresh();
    this.timer=setInterval(()=>void this.refresh(),projectionInteger(process.env,'RANKING_COMPUTE_RECONCILE_MS',5000,1000,60_000));
    this.timer.unref();
  }
  private refresh() {
    if(this.refreshing)return this.refreshing;
    this.refreshing=this.client.version().then(version=>{if(version)this.selected=version;}).finally(()=>{this.refreshing=null;});
    return this.refreshing;
  }
  /** Indexed local Core reads only: no remote probe or projection/count SQL on a cache HIT. */
  private async authority():Promise<Authority> {
    if(!this.core)throw new ServiceUnavailableException('Core authority is unavailable');
    const [row]=await this.core.$queryRaw<Authority[]>`SELECT s.consumer_id AS consumer,p.generation_id::text AS generation,
      p.fingerprint,coalesce(r.fingerprint,'0') AS "coreRevision",coalesce(rp.fingerprint,'0') AS "pioneerRevision",coalesce(rc.fingerprint,'0') AS "completionRevision"
      FROM projection_serving_state s JOIN core_projection_publications p ON p.consumer_id=s.consumer_id
      LEFT JOIN scoring_revisions r ON r.id='ranking:players' LEFT JOIN scoring_revisions rp ON rp.id='ranking:pioneer'
      LEFT JOIN scoring_revisions rc ON rc.id='ranking:completed-jobs' WHERE s.singleton`;
    if(!row||!/^\d+$/.test(row.coreRevision)||row.fingerprint!==this.local?.expectedFingerprint)
      throw new ServiceUnavailableException('Published ranking authority is unavailable');
    return row;
  }
  private matches(version:ComputeVersion,authority:Authority) {
    return version.release===process.env.APP_RELEASE&&version.fingerprint===authority.fingerprint&&version.coreRevision===authority.coreRevision
      &&(version.pioneerRevision??'0')===authority.pioneerRevision&&(version.completionRevision??'0')===(authority.completionRevision??'0')&&version.consumer===authority.consumer&&version.generation===authority.generation;
  }
  private async current(version:ComputeVersion) {return this.matches(version,await this.authority());}
  async read<T>(board:CachedBoard,query:RankingQuery,computeLocal:(version:ComputeVersion)=>Promise<ComputeResponse>):Promise<CachedRanking<T>|null> {
    if(!this.enabled)return null;
    const authority=await this.authority();
    const cacheQuery=query.dataset?{...query,dataset:undefined}:query;
    const namespace=query.dataset?'pioneer:':'';
    let version=this.selected;
    if(authority.consumer!==process.env.PROJECTION_CONSUMER_ID&&(!version||!this.matches(version,authority))) {await this.refresh();version=this.selected;}
    if(version&&this.matches(version,authority)) {
      const target=version;
      let published=target;
      try {
        return await this.cache.getOrCompute<T>(cacheQuery,async()=>{
          const response=await this.client.compute(board,query,target);
          if(!response)throw new Error('Remote compute unavailable');
          published=response.version;
          const current=await this.current(published);
          if(current)this.selected=published;
          this.metrics.remote++;
          // A concurrent source commit may finish after this request started.
          // Return its real snapshot as updating, without caching it as current.
          return {...response.result,...(!current?{updating:true}:{})} as CachedRanking<T>;
        },{board,version:{key:namespace+'compute-v1:'+computeVersionKey(target),current:()=>this.current(published),publishKey:()=>namespace+'compute-v1:'+computeVersionKey(published)}});
      } catch {this.metrics.fallbacks++;}
    }
    if(this.localSelected?.coreRevision===authority.coreRevision&&this.localSelected.fingerprint===authority.fingerprint&&(this.localSelected.pioneerRevision??'0')===authority.pioneerRevision&&(this.localSelected.completionRevision??'0')===(authority.completionRevision??'0')) {
      const cached=await this.cache.get<T>(cacheQuery,namespace+'compute-v1:'+computeVersionKey(this.localSelected),board);
      if(cached)return cached;
    }
    if(process.env.RANKING_SECONDARY_ONLY==='true') {
      this.metrics.unavailable++;
      throw new ServiceUnavailableException({code:'RANKING_PREPARING',message:'Secondary ranking compute is unavailable'});
    }
    const fallbackKey=createHash('sha256').update(JSON.stringify([board,query,authority.coreRevision,authority.pioneerRevision,authority.completionRevision])).digest('hex');
    const existing=this.fallbackFlights.get(fallbackKey);
    if(existing)return existing as Promise<CachedRanking<T>>;
    const pending=this.fallback.run(async()=>{
      if(!this.local?.enabled)throw new ServiceUnavailableException('Local fallback is unavailable');
      let localVersion=await this.local.versionedSnapshot(async(_tx,v)=>v,{allowUpdating:true});
      const latest=await this.authority();
      // These are minimum requirements for the NEW SQL snapshot, not a claim
      // that this earlier metadata query already includes the completed jobs.
      localVersion={...localVersion,coreRevision:latest.coreRevision,pioneerRevision:latest.pioneerRevision,completionRevision:latest.completionRevision??'0'};
      if(localVersion.fingerprint!==latest.fingerprint) {
        this.metrics.unavailable++;throw new ServiceUnavailableException({code:'RANKING_PREPARING',message:'Local ranking is catching up'});
      }
      return this.cache.getOrCompute(cacheQuery,async()=>{
        this.metrics.local++;
        const response=await computeLocal(localVersion);
        if(!snapshotAtLeast(localVersion,response.version))throw new ServiceUnavailableException({code:'RANKING_PREPARING',message:'Local ranking is catching up'});
        localVersion=response.version;this.localSelected=localVersion;
        const now=await this.authority();
        return {...response.result,...(now.coreRevision!==localVersion.coreRevision||now.completionRevision!==(localVersion.completionRevision??'0')?{updating:true}:{})} as CachedRanking<T>;
      },
        {board,version:{key:namespace+'compute-v1:'+computeVersionKey(localVersion),current:async()=>{
          const now=await this.authority();
          return now.coreRevision===localVersion.coreRevision&&now.fingerprint===localVersion.fingerprint&&now.pioneerRevision===(localVersion.pioneerRevision??'0')&&(now.completionRevision??'0')===(localVersion.completionRevision??'0')
            &&await this.local!.revision()===`local:${localVersion.generation}:${localVersion.revision}:${localVersion.coreRevision}`;
        },publishKey:()=>namespace+'compute-v1:'+computeVersionKey(localVersion)}});
    }).finally(()=>this.fallbackFlights.delete(fallbackKey));
    this.fallbackFlights.set(fallbackKey,pending);
    return pending;
  }
  /** Background callers never trigger a local fallback on the gateway. */
  async warm(board:CachedBoard,query:RankingQuery,version:ComputeVersion) {
    const cacheQuery=query.dataset?{...query,dataset:undefined}:query;
    const namespace=query.dataset?'pioneer:':'';
    if(!this.enabled||!this.cache.isReady()||!this.cache.isWhitelisted(cacheQuery,board)||!await this.current(version))return {accepted:false};
    const cached=await this.cache.get(cacheQuery,namespace+'compute-v1:'+computeVersionKey(version),board);
    if(cached)return {accepted:true};
    if(!await this.cache.warmupCapacity())return {accepted:false};
    let published=version;
    const result=await this.cache.getOrCompute<PlayerTopEntry|GearTopEntry>(cacheQuery,async()=>{
      const response=await this.client.compute(board,query,version);
      if(!response||!await this.current(response.version))throw new ServiceUnavailableException('Warmup snapshot unavailable');
      published=response.version;this.selected=published;
      return response.result;
    },{board,version:{key:namespace+'compute-v1:'+computeVersionKey(version),current:()=>this.current(published),publishKey:()=>namespace+'compute-v1:'+computeVersionKey(published)}});
    this.metrics.warmed++;
    return {accepted:result.available};
  }
  getMetrics(){return {...this.metrics,enabled:this.enabled,localRunning:this.fallback.running,selected:this.selected?computeVersionKey(this.selected):null};}
  onModuleDestroy(){if(this.timer)clearInterval(this.timer);}
}

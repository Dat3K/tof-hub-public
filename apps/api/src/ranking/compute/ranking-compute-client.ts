import {Inject,Injectable,Optional,type OnModuleDestroy} from '@nestjs/common';
import {Agent,request} from 'node:http';
import {isIP} from 'node:net';
import {createHash} from 'node:crypto';
import {createGunzip} from 'node:zlib';
import {projectionInteger} from '../projection/projection-config';
import type {RankingQuery} from '../ranking.service';
import {COMPUTE_PROTOCOL,ComputeResponseSchema,ComputeVersionSchema,computeVersionKey,snapshotAtLeast,MAX_COMPUTE_BYTES,type ComputeVersion,type ComputeResponse} from './compute-contract';
import {ComputeLimiter} from './compute-limiter';
import {LocalRankingReadService} from '../projection/local-ranking-read.service';
import {assertJsonDepth,safeJsonReviver} from '../../security/json-safety';

/** WireGuard/loopback only. No redirects, automatic retries, public DNS or arbitrary destinations. */
export function computeEndpoint(raw:string) {
  const url=new URL(raw);
  const host=url.hostname;
  const parts=host.split('.').map(Number);
  const privateHost=isIP(host)===4&&(parts[0]===10||parts[0]===127||
    (parts[0]===192&&parts[1]===168)||(parts[0]===172&&parts[1]>=16&&parts[1]<=31));
  if(url.protocol!=='http:'||!privateHost||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new Error('Compute origin must be a private IPv4 HTTP origin');
  return url;
}

@Injectable()
export class RankingComputeClient implements OnModuleDestroy {
  private readonly enabled=process.env.RANKING_REMOTE_COMPUTE_ENABLED==='true';
  private readonly publisher=process.env.RANKING_CACHE_PUBLISH_ENABLED==='true';
  private readonly origin=this.enabled?computeEndpoint(process.env.RANKING_COMPUTE_ORIGIN??''):null;
  private readonly gatewayOrigin=this.publisher?computeEndpoint(process.env.RANKING_CACHE_GATEWAY_ORIGIN??''):null;
  private readonly secret=process.env.RANKING_COMPUTE_SECRET;
  private readonly concurrency=projectionInteger(process.env,'RANKING_COMPUTE_CLIENT_CONCURRENCY',2,1,16);
  private readonly limiter=new ComputeLimiter(this.concurrency);
  private readonly agent=new Agent({keepAlive:true,maxSockets:this.concurrency,maxFreeSockets:this.concurrency});
  private readonly timeout=projectionInteger(process.env,'RANKING_COMPUTE_TIMEOUT_MS',15_000,100,55_000);
  private readonly cooldown=projectionInteger(process.env,'RANKING_COMPUTE_COOLDOWN_MS',15_000,1000,300_000);
  private openUntil=0;
  private probing=false;
  private readonly flights=new Map<string,Promise<ComputeResponse|null>>();
  private readonly metrics={requests:0,successes:0,failures:0,rejected:0,bytes:0,wireBytes:0,totalDurationMs:0,maxDurationMs:0};
  constructor(@Optional() @Inject(LocalRankingReadService) private readonly localRead:LocalRankingReadService|null=null) {
    if((this.enabled||this.publisher)&&(!this.secret||this.secret.length<32))throw new Error('Remote compute requires a service secret of at least 32 characters');
  }
  private async exchange(path:string,body?:unknown,origin=this.origin,namespace='ranking-compute',timeout=this.timeout):Promise<unknown> {
    if(!origin)throw new Error('Remote compute is disabled');
    const data=body===undefined?undefined:Buffer.from(JSON.stringify(body));
    return new Promise((resolve,reject)=>{
      const req=request(new URL((process.env.API_PREFIX??'api/v1').replace(/^\/+|\/+$/g,'')+'/internal/'+namespace+'/'+path,origin),{
        agent:this.agent,method:data?'POST':'GET',headers:{'x-tof-compute-key':this.secret!,'accept-encoding':'gzip',
          ...(data?{'content-type':'application/json','content-length':data.length}:{})},
      },res=>{
        if(res.statusCode!==200){res.destroy();reject(new Error('Compute unavailable'));return;}
        const encoding=res.headers['content-encoding'];
        if(encoding&&encoding!=='gzip'){res.destroy();reject(new Error('Unsupported compute encoding'));return;}
        const input=encoding==='gzip'?res.pipe(createGunzip()):res;
        const chunks:Buffer[]=[];let bytes=0,wireBytes=0;
        res.on('data',(chunk:Buffer)=>{wireBytes+=chunk.length;if(wireBytes>MAX_COMPUTE_BYTES)res.destroy(new Error('Compute wire response exceeds budget'));});
        input.on('data',(chunk:Buffer)=>{
          bytes+=chunk.length;
          if(bytes>MAX_COMPUTE_BYTES){input.destroy(new Error('Compute response exceeds budget'));res.destroy();return;}
          chunks.push(chunk);
        });
        res.on('error',reject);
        input.on('error',reject);
        input.on('end',()=>{
          this.metrics.bytes+=bytes;
          this.metrics.wireBytes+=wireBytes;
          try {
            const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
            assertJsonDepth(text);resolve(JSON.parse(text,safeJsonReviver));
          } catch {reject(new Error('Invalid compute JSON'));}
        });
      });
      // A wall-clock deadline also bounds trickled responses; socket inactivity alone does not.
      const timer=setTimeout(()=>req.destroy(new Error('Compute deadline exceeded')),timeout);
      timer.unref();req.on('close',()=>clearTimeout(timer));req.on('error',reject);
      req.end(data);
    });
  }
  private async limited<T>(work:()=>Promise<T>):Promise<T|null> {
    if((!this.enabled&&!this.publisher)||Date.now()<this.openUntil||this.probing){this.metrics.rejected++;return null;}
    return this.limiter.run(async()=>{
      // Only one recovery probe after an open circuit, without serializing healthy traffic.
      const recovery=this.openUntil!==0;
      if(recovery&&this.probing)return null;
      if(recovery)this.probing=true;
      this.metrics.requests++;
      const started=Date.now();
      try {
        const result=await work();this.openUntil=0;this.metrics.successes++;return result;
      } catch {
        this.metrics.failures++;this.openUntil=Date.now()+this.cooldown;return null;
      } finally {const elapsed=Date.now()-started;this.metrics.totalDurationMs+=elapsed;this.metrics.maxDurationMs=Math.max(this.metrics.maxDurationMs,elapsed);if(recovery)this.probing=false;}
    }).catch(()=>{this.metrics.rejected++;return null;});
  }
  async version():Promise<ComputeVersion|null> {
    if(!this.enabled)return null;
    return this.limited(async()=>{
      const raw=await this.exchange('version') as {protocol?:unknown;version?:unknown};
      if(raw?.protocol!==COMPUTE_PROTOCOL)throw new Error('Incompatible compute protocol');
      const version=ComputeVersionSchema.parse(raw.version);
      this.compatible(version);
      return version;
    });
  }
  /** Caller supplies an already selected published version. No hidden version read on cache HIT. */
  async compute(board:'players'|'gear',query:RankingQuery,expectedVersion:ComputeVersion):Promise<ComputeResponse|null> {
    if(!this.enabled)return null;
    const normalized:Record<string,string>={};
    for(const [key,value] of Object.entries(query)) {
      if(value===undefined||value===false)continue;
      normalized[key]=key==='verified'?'1':Array.isArray(value)?value.join(','):String(value);
    }
    const key=createHash('sha256').update(JSON.stringify([board,computeVersionKey(expectedVersion),Object.entries(normalized).sort(([a],[b])=>a.localeCompare(b))])).digest('hex');
    const existing=this.flights.get(key);
    if(existing)return existing;
    const pending=this.limited(async()=>{
      this.compatible(expectedVersion);
      const result=ComputeResponseSchema.parse(await this.exchange('board',{
        protocol:COMPUTE_PROTOCOL,board,query:normalized,expectedVersion,deadline:Date.now()+(query.dataset?180_000:this.timeout),
      },this.origin,'ranking-compute',query.dataset?180_000:this.timeout));
      if(result.board!==board||!snapshotAtLeast(expectedVersion,result.version)||result.result.entries.length>query.limit)throw new Error('Compute version or board mismatch');
      return result as ComputeResponse;
    }).finally(()=>this.flights.delete(key));
    this.flights.set(key,pending);
    return pending;
  }
  async warm(board:'players'|'gear',query:RankingQuery,version:ComputeVersion):Promise<'accepted'|'paused'|'unavailable'> {
    if(!this.publisher||query.q)return 'paused';
    const normalized:Record<string,string>={};
    for(const [key,value] of Object.entries(query))if(value!==undefined&&value!==false)normalized[key]=key==='verified'?'1':Array.isArray(value)?value.join(','):String(value);
    return (await this.limited(async()=>{
      const result=await this.exchange('warm',{protocol:COMPUTE_PROTOCOL,board,query:normalized,expectedVersion:version,deadline:Date.now()+(query.dataset?180_000:this.timeout)},this.gatewayOrigin,'ranking-cache',query.dataset?180_000:this.timeout) as {accepted?:unknown};
      return result?.accepted===true?'accepted' as const:'paused' as const;
    }))??'unavailable';
  }
  private compatible(version:ComputeVersion) {
    if(version.release!==process.env.APP_RELEASE||!this.localRead?.expectedFingerprint||version.fingerprint!==this.localRead.expectedFingerprint)
      throw new Error('Incompatible compute release or scoring algorithm');
  }
  getMetrics(){return {...this.metrics,running:this.limiter.running,circuitOpen:Date.now()<this.openUntil,enabled:this.enabled};}
  onModuleDestroy(){this.agent.destroy();}
}

import {Injectable,ServiceUnavailableException,type OnModuleDestroy} from '@nestjs/common';
import {Agent,request} from 'node:http';
import {JobLeaseLostError,JobUnitMismatchError,type JobUnit} from '../database/job-unit';
import {computeEndpoint} from '../ranking/compute/ranking-compute-client';
import {projectionInteger} from '../ranking/projection/projection-config';
import {assertJsonDepth,safeJsonReviver} from '../security/json-safety';
import {PlayerImportConflict,type PlayerImportAction} from './player-import-plan';
import type {ImportFence,ImportIdentity,ImportReadState,PlayerImportTransport} from './prisma-player-import';
import type {UploadWrite} from './player-store.repository';
import {IMPORT_CORE_PROTOCOL,ImportCommitRequestSchema,ImportReadSchema,ImportResultSchema,ImportStateRequestSchema,
  importCoreJson,MAX_IMPORT_CORE_BYTES,sourceImportActions} from './import-core-contract';

@Injectable()
export class ImportCoreClient implements PlayerImportTransport,OnModuleDestroy {
  readonly enabled=process.env.PLAYER_IMPORT_TRANSPORT==='core-rpc';
  private readonly origin=this.enabled?computeEndpoint(process.env.PLAYER_IMPORT_CORE_ORIGIN??''):null;
  private readonly secret=process.env.IMPORT_CORE_SECRET;
  private readonly timeout=projectionInteger(process.env,'IMPORT_CORE_TIMEOUT_MS',45_000,1000,60_000);
  private readonly agent=new Agent({keepAlive:true,maxSockets:2,maxFreeSockets:2});
  private unavailableUntil=0;
  private readonly metrics={reads:0,commits:0,replays:0,conflicts:0,failures:0,requestBytes:0,responseBytes:0,lastHttpStatus:0};
  constructor() {
    if(!['local','core-rpc'].includes(process.env.PLAYER_IMPORT_TRANSPORT??'local'))throw new Error('Invalid player import transport');
    if(this.enabled&&(!this.secret||this.secret.length<32||process.env.PLAYER_IMPORT_WRITE_MODE!=='source'))throw new Error('Import Core requires source mode and a service credential');
  }
  get ready(){return !this.enabled||Date.now()>=this.unavailableUntil;}
  getMetrics(){return {...this.metrics,enabled:this.enabled,ready:this.ready};}
  private async exchange(path:string,body:unknown):Promise<Record<string,unknown>> {
    if(!this.origin||!this.ready)throw new ServiceUnavailableException('Import Core is temporarily unavailable');
    try {
      const data=Buffer.from(importCoreJson(body));this.metrics.requestBytes+=data.length;
      const response=await new Promise<Record<string,unknown>>((resolve,reject)=>{
        const req=request(new URL('/'+(process.env.API_PREFIX??'api/v1').replace(/^\/+|\/+$/g,'')+'/internal/import-core/'+path,this.origin!),{
          agent:this.agent,method:'POST',headers:{'content-type':'application/json','content-length':data.length,'x-tof-import-key':this.secret!},
        },res=>{
          this.metrics.lastHttpStatus=res.statusCode??0;
          if(res.statusCode!==200){res.destroy();reject(new Error('Import Core unavailable'));return;}
          const chunks:Buffer[]=[];let size=0;
          res.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>MAX_IMPORT_CORE_BYTES){res.destroy(new Error('Import Core response exceeds budget'));return;}chunks.push(chunk);});
          res.on('error',reject);res.on('end',()=>{
            this.metrics.responseBytes+=size;
            try {const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));assertJsonDepth(text);resolve(JSON.parse(text,safeJsonReviver));}
            catch {reject(new Error('Invalid Import Core response'));}
          });
        });
        const timer=setTimeout(()=>req.destroy(new Error('Import Core deadline exceeded')),this.timeout);timer.unref();
        req.on('close',()=>clearTimeout(timer));req.on('error',reject);req.end(data);
      });
      if(response?.protocol!==IMPORT_CORE_PROTOCOL)throw new Error('Import Core protocol mismatch');
      return response;
    } catch {
      // Unknown commit outcomes remain durable. Drop preferred-node readiness so
      // the existing Core worker can reclaim through its lease protocol.
      this.metrics.failures++;this.unavailableUntil=Date.now()+60_000;
      throw new ServiceUnavailableException('Import Core is temporarily unavailable; the accepted job will retry');
    }
  }
  private common(identity:ImportIdentity,unit:JobUnit) {
    return {protocol:IMPORT_CORE_PROTOCOL,release:process.env.APP_RELEASE,fingerprint:unit.projectionFingerprint,
      identity,unit,deadline:Date.now()+this.timeout};
  }
  private outcome(response:Record<string,unknown>) {
    if(response.status==='conflict'){this.metrics.conflicts++;throw new PlayerImportConflict();}
    if(response.status==='lease-lost')throw new JobLeaseLostError();
    if(response.status==='unit-mismatch')throw new JobUnitMismatchError();
    if(!['read','committed','replayed'].includes(String(response.status)))throw new ServiceUnavailableException('Import Core did not confirm the operation');
  }
  async read(identity:ImportIdentity,upload:Omit<UploadWrite,'playerId'>|undefined,unit:JobUnit):Promise<{read:ImportReadState}|{replayed:unknown}> {
    this.metrics.reads++;
    const response=await this.exchange('state',ImportStateRequestSchema.parse({...this.common(identity,unit),upload}));
    this.outcome(response);
    if(response.status==='replayed'){this.metrics.replays++;return {replayed:ImportResultSchema.parse(response.result)};}
    return {read:ImportReadSchema.parse(response.read)};
  }
  async commit<T>(identity:ImportIdentity,read:ImportFence,actions:readonly PlayerImportAction[],result:T,unit:JobUnit):Promise<T> {
    this.metrics.commits++;
    const response=await this.exchange('commit',ImportCommitRequestSchema.parse({...this.common(identity,unit),
      read:{state:{player:read.state.player?{id:read.state.player.id}:null},version:read.version},actions:sourceImportActions(actions),result}));
    this.outcome(response);
    return ImportResultSchema.parse(response.result) as T;
  }
  onModuleDestroy(){this.agent.destroy();}
}

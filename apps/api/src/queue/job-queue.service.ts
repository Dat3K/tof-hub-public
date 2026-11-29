import {BadRequestException,HttpException,HttpStatus,Inject,Injectable,Logger,Optional,type OnModuleDestroy,type OnModuleInit,ServiceUnavailableException} from '@nestjs/common';
import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {normalizeIp} from '../wish/wish-query.validation';
import type {QueueBoard,QueueJob} from '@tof-hub/contracts';
import {MemoryQueueStore,QUEUE_ATTEMPTS_WITHOUT_PROGRESS,isResumableImport,type ClaimedJob,type JobError,type JobKind,type JobState,type QueueStore,type StoredJob} from './job-queue.store';
import {JOB_HEARTBEAT_MS,JobLeaseLostError,JobPartialFailureError,type JobUnit} from '../database/job-unit';
import {AbuseService,UploadViolation} from '../security/abuse.service';
import {NotificationsService} from '../notifications/notifications.service';
import type {BinaryPayloadSource} from '../database/binary-payload';
import {LocalRankingReadService} from '../ranking/projection/local-ranking-read.service';
import {QUEUE_KINDS,QUEUE_DELIVERY_PROTOCOL,type QueueDeliveryReceipt} from '@tof-hub/contracts';
import {ImportCoreClient} from '../players/import-core-client';

export const QUEUE_STORE='QUEUE_STORE';
/** Jobs waiting at once (all kinds); one more is refused with 503. */
export const MAX_WAITING=20;
/** Keep the latest five finished jobs, including results, for each requester. */
const RECENT_JOBS_PER_REQUESTER=5;
const QUEUE_DELIVERY=Symbol('queue-delivery');
export interface QueueHandlerDelivery {
  [QUEUE_DELIVERY]:true;
  result:unknown;
  delivery:unknown;
}
/** Persist a compact job result while making a short-lived private result available to the submitting page. */
export function withQueueDelivery(result:unknown,delivery:unknown):QueueHandlerDelivery {
  return {[QUEUE_DELIVERY]:true,result,delivery};
}
function isQueueHandlerDelivery(value:unknown):value is QueueHandlerDelivery {
  return !!value&&typeof value==='object'&&(value as QueueHandlerDelivery)[QUEUE_DELIVERY]===true;
}
/** Recent finished jobs shown in the queue history. */
const BOARD_LIMIT=20;
/** A worker of another process may have enqueued work: the queue is also checked on this beat. */
const POLL_MS=2000,PRUNE_MS=10*60*1000;

/** Codes are safe to report; ORM messages/stacks can contain the private import payload. */
function failureCode(reason:unknown) {
  const code=reason&&typeof reason==='object'&&'code' in reason?String(reason.code):'';
  return `${reason instanceof Error?reason.name:'unknown error'}${/^(?:P\d{4}|\d{5}|ECONN\w+|ETIMEDOUT)$/.test(code)?` ${code}`:''}`;
}

/** Runs one job's payload; throws an HttpException to fail it with that status and message. */
export interface JobExecution {
  unit(key:string,inputHash:string,advance?:boolean):JobUnit;
  setTotal(total:number):Promise<void>;
  record(unit:JobUnit,result:unknown):Promise<void>;
}
export type JobHandler=(payload:Buffer,context:{ip:string;execution?:JobExecution})=>Promise<unknown>;
type StreamJobHandler=(payload:BinaryPayloadSource,context:{ip:string;execution?:JobExecution})=>Promise<unknown>;
interface WorkerSlot {
  draining:boolean;pendingFinish:(()=>Promise<void>)|null;stopActiveLease:(()=>void)|null;
  failures:number;retryAt:number;lastFailureLog:number;
}

/** A job as its requester sees it; the board of /tools/queue (both in @tof-hub/contracts). */
export type PublicJob=QueueJob;
export type {QueueBoard};

export const hashIp=(ip:string)=>createHash('sha256').update((process.env.IP_HASH_SALT??'')+normalizeIp(ip)).digest('hex');
const iso=(date:Date|null)=>date?date.toISOString():null;
const duration=(job:StoredJob)=>job.startedAt&&job.finishedAt?job.finishedAt.getTime()-job.startedAt.getTime():null;

/**
 * The shared queue of heavy operations (docs/architecture/job-queue.md): wish imports, player files, build imports and
 * profile saves run one at a time, oldest first, so a burst of uploads cannot overload the API or the database. One
 * active job per IP; the requester polls its job, everyone can see the queue without names.
 */
@Injectable()
export class JobQueueService implements OnModuleInit,OnModuleDestroy {
  /** An API-only node must neither claim work nor expire another node's jobs. */
  private readonly workerEnabled=process.env.QUEUE_WORKER_ENABLED!=='false';
  private readonly admissionEnabled=process.env.QUEUE_ADMISSION_ENABLED!=='false';
  private readonly handlers=new Map<JobKind,JobHandler>();
  private readonly streamHandlers=new Map<JobKind,StreamJobHandler>();
  private readonly recoveryVersions=new Map<JobKind,string>();
  private readonly projectionFingerprints=new Map<JobKind,string>();
  private readonly workerId=randomUUID();
  private readonly nodeId=process.env.QUEUE_NODE_ID;
  private readonly preferredNode=process.env.QUEUE_PREFERRED_NODE;
  private readonly workerKinds=process.env.QUEUE_WORKER_KINDS?new Set(process.env.QUEUE_WORKER_KINDS.split(',')):null;
  private presencePending=false;
  private preferredReady=false;
  private readonly logger=new Logger('JobQueue');
  private readonly slots:WorkerSlot[];
  private finalizing=false;
  private lastProjectionLog=0;
  private stopped=false;
  private timers:ReturnType<typeof setInterval>[]=[];
  private readonly store:QueueStore;
  constructor(@Optional() @Inject(QUEUE_STORE) store?:QueueStore|null,@Optional() @Inject(AbuseService) private readonly abuse?:AbuseService,
    @Optional() @Inject(NotificationsService) private readonly notifications?:NotificationsService,
    @Optional() @Inject(LocalRankingReadService) private readonly localRead?:LocalRankingReadService,
    @Optional() @Inject(ImportCoreClient) private readonly importCore?:ImportCoreClient) {
    this.store=store??new MemoryQueueStore();
    const concurrency=process.env.QUEUE_WORKER_CONCURRENCY??'1';
    if(!/^[1-4]$/.test(concurrency))throw new Error('QUEUE_WORKER_CONCURRENCY must be between 1 and 4');
    this.slots=Array.from({length:Number(concurrency)},()=>({draining:false,pendingFinish:null,stopActiveLease:null,failures:0,retryAt:0,lastFailureLog:0}));
    for(const name of [this.nodeId,this.preferredNode])if(name&&!/^[a-z][a-z0-9_-]{0,63}$/.test(name))throw new Error('Invalid queue node configuration');
    if(this.preferredNode&&!this.nodeId)throw new Error('Queue preference requires QUEUE_NODE_ID');
    if(this.workerKinds&&[...this.workerKinds].some(kind=>!QUEUE_KINDS.includes(kind as JobKind)))throw new Error('Invalid queue worker kinds');
  }

  async onModuleInit() {
    if(!this.workerEnabled)return;
    const expired=await this.store.expireStale().catch(()=>0);
    if(expired)this.logger.warn(`${expired} interrupted job(s) expired`);
    // Clean up retained history before accepting new traffic after a restart.
    await this.prune();
    this.timers=[setInterval(()=>this.kick(),POLL_MS),setInterval(()=>void this.prune(),PRUNE_MS)];
    for(const timer of this.timers)timer.unref();
    this.kick();
  }
  onModuleDestroy() {this.stopped=true;for(const timer of this.timers)clearInterval(timer);for(const slot of this.slots)slot.stopActiveLease?.();}

  register(kind:JobKind,handler:JobHandler,options?:{recoveryVersion:string;projectionFingerprint?:string}) {
    this.streamHandlers.delete(kind);
    this.handlers.set(kind,handler);
    if(options)this.recoveryVersions.set(kind,options.recoveryVersion);else this.recoveryVersions.delete(kind);
    if(options?.projectionFingerprint) {
      if(!/^[a-f0-9]{64}$/.test(options.projectionFingerprint))throw new Error('Invalid import projection fingerprint');
      this.projectionFingerprints.set(kind,options.projectionFingerprint);
    } else this.projectionFingerprints.delete(kind);
  }
  registerStream(kind:JobKind,handler:StreamJobHandler,options:{recoveryVersion:string;projectionFingerprint?:string}) {
    this.register(kind,(payload,context)=>handler({size:payload.length,read:async function*(){yield payload;}},context),options);
    this.streamHandlers.set(kind,handler);
  }

  /** Queues a payload that passed the cheap checks; refuses a second active job of the same IP and a full queue. */
  async enqueue(kind:JobKind,payload:Buffer,ip:string,idempotencyKey?:string,canonicalHash?:string):Promise<PublicJob> {
    if(!this.admissionEnabled)throw new ServiceUnavailableException('This operation is not available');
    if(!this.handlers.has(kind))throw new ServiceUnavailableException('This operation is not available');
    if(idempotencyKey!==undefined&&!/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey))throw new BadRequestException('Invalid idempotency key');
    if(canonicalHash!==undefined&&(kind!=='players-import'||!/^[a-f0-9]{64}$/.test(canonicalHash)))throw new Error('Invalid internal queue payload identity');
    const ipHash=hashIp(ip),requestHash=canonicalHash??createHash('sha256').update(payload).digest('hex');
    if(kind==='build-import'&&this.store.reusableBuild) {
      const previous=await this.store.reusableBuild(ipHash,requestHash,this.recoveryVersions.get(kind),this.projectionFingerprints.get(kind));
      if(previous)return this.view(previous,previous.finishedAt?[]:await this.store.active(),await this.averages());
    }
    // The unchanged Players client can safely repeat the exact sealed upload
    // after losing the HTTP response; Build re-opening keeps its old behavior.
    const requestKey=idempotencyKey!==undefined||isResumableImport(kind)
      ?createHash('sha256').update(JSON.stringify(idempotencyKey!==undefined?['explicit',idempotencyKey]:kind==='players-import'?['players',requestHash]:['build',randomUUID()])).digest('hex'):undefined;
    if(requestKey) {
      const previous=await this.store.findRequest(ipHash,kind,requestKey,requestHash);
      if(previous)return this.view(previous,previous.finishedAt?[]:await this.store.active(),await this.averages());
    }
    const active=await this.store.active();
    if(active.some(job=>job.ipHash===ipHash))throw new HttpException('One operation at a time: wait for your queued one to finish',HttpStatus.TOO_MANY_REQUESTS);
    if(active.filter(job=>job.state==='queued').length>=MAX_WAITING)throw new ServiceUnavailableException('The queue is full, try again in a minute');
    if(this.abuse) {
      await this.abuse.assertAllowed(ip);
      await this.abuse.uploadBudget(ip,kind);
      // Build files also reopen the editor/optimizer: validate and deliver them again.
      // Player storage deduplicates captures; queue admission and the daily budget still apply.
      if(kind!=='build-profile'&&kind!=='build-import') {
        const sealed=kind==='wish-import'?(JSON.parse(payload.toString('utf8')) as {envelope:{format:string;wrapped_key:string;nonce:string;ciphertext:string;tag:string}}).envelope:undefined;
        const identity=sealed?JSON.stringify([sealed.format,sealed.wrapped_key,sealed.nonce,sealed.ciphertext,sealed.tag]):payload;
        await this.abuse.duplicate(ip,createHash('sha256').update(kind).update(canonicalHash??identity).digest('hex'));
      }
    }
    const job=await this.store.insert({id:randomUUID(),kind,ipHash,ip:normalizeIp(ip),payload,
      requestKey,requestHash:requestKey?requestHash:undefined,recoveryVersion:this.recoveryVersions.get(kind),projectionFingerprint:this.projectionFingerprints.get(kind)});
    await this.notifications?.queued(job,payload.length);
    this.kick();
    return this.view(job,[...active,job],await this.averages());
  }

  /** The job for its requester: another IP gets null (a leaked id alone reveals nothing). Without `ip`: no check (tests). */
  async get(id:string,ip?:string):Promise<PublicJob|null> {
    if(!/^[0-9a-f-]{36}$/.test(id))return null;
    const job=await this.resolveJob(id,ip===undefined?undefined:hashIp(ip));
    if(!job||(ip!==undefined&&job.ipHash!==hashIp(ip)))return null;
    return this.view(job,job.finishedAt?[]:await this.store.active(),await this.averages());
  }

  /** One-time, IP-bound response for the page that submitted a job. */
  async takeDelivery(id:string,ip:string):Promise<unknown|null> {
    if(!/^[0-9a-f-]{36}$/.test(id))return null;
    const ipHash=hashIp(ip),job=await this.resolveJob(id,ipHash);
    return job?this.store.takeDelivery(job.id,ipHash,new Date()):null;
  }

  private deliveryReceipt(job:StoredJob) {
    return createHmac('sha256',process.env.IP_HASH_SALT??'local-only').update(
      JSON.stringify([QUEUE_DELIVERY_PROTOCOL,job.id,job.ipHash,job.deliveryExpiresAt?.toISOString()])).digest('hex');
  }
  async readDelivery(id:string,ip:string):Promise<QueueDeliveryReceipt|null> {
    if(!/^[0-9a-f-]{36}$/.test(id))return null;
    const job=await this.resolveJob(id,hashIp(ip));
    if(!job||job.state!=='complete'||job.delivery===null||!job.deliveryExpiresAt||job.deliveryExpiresAt.getTime()<=Date.now())return null;
    return {protocol:QUEUE_DELIVERY_PROTOCOL,data:job.delivery,receipt:this.deliveryReceipt(job)};
  }
  async acknowledgeDelivery(id:string,ip:string,receipt:unknown):Promise<boolean> {
    if(typeof receipt!=='string'||!/^[a-f0-9]{64}$/.test(receipt)||!/^[0-9a-f-]{36}$/.test(id))return false;
    const ipHash=hashIp(ip),job=await this.resolveJob(id,ipHash);
    if(!job?.deliveryExpiresAt||!timingSafeEqual(Buffer.from(receipt,'hex'),Buffer.from(this.deliveryReceipt(job),'hex')))return false;
    return (await this.store.takeDelivery(job.id,ipHash,new Date()))!==null;
  }

  private async resolveJob(id:string,ipHash?:string):Promise<StoredJob|null> {
    let job=await this.store.get(id);
    const visited=new Set<string>();
    while(job) {
      if(ipHash!==undefined&&job.ipHash!==ipHash)return null;
      if(visited.has(job.id)||visited.size>=32)return null;
      visited.add(job.id);
      if(!job.replacementJobId)return job;
      const next=await this.store.get(job.replacementJobId);
      if(!next||next.ipHash!==job.ipHash)return null;
      job=next;
    }
    return null;
  }

  async board(ip:string):Promise<QueueBoard> {
    const ipHash=hashIp(ip),active=await this.store.active(),finished=await this.store.finished(new Date(0),BOARD_LIMIT);
    const policy=await this.concurrencyPolicy(),perKind=new Map<JobKind,number>();
    let waiting=0;
    return {
      active:active.map(job=>({seq:job.seq,kind:job.kind,state:job.state,position:job.state==='queued'?
        policy.maxRunning>1?(perKind.set(job.kind,(perKind.get(job.kind)??0)+1),perKind.get(job.kind)!):++waiting:0,createdAt:job.createdAt.toISOString(),
        startedAt:iso(job.startedAt),mine:job.ipHash===ipHash})),
      recent:finished.map(job=>({seq:job.seq,kind:job.kind,state:job.state,createdAt:job.createdAt.toISOString(),startedAt:iso(job.startedAt),
        finishedAt:iso(job.finishedAt),durationMs:duration(job),mine:job.ipHash===ipHash})),
      averageMs:await this.averages(),limits:{maxWaiting:MAX_WAITING,perIp:1,...policy},
    };
  }

  private async averages() {return averagesOf(await this.store.finished(new Date(0),200));}
  private async concurrencyPolicy() {return this.store.policy?this.store.policy():{maxRunning:1,perKind:1};}

  private async view(job:StoredJob,active:StoredJob[],averages:Partial<Record<JobKind,number>>):Promise<PublicJob> {
    const parallel=(await this.concurrencyPolicy()).maxRunning>1;
    const queued=active.filter(item=>item.state==='queued'&&(!parallel||item.kind===job.kind));
    const position=job.state==='queued'?queued.findIndex(item=>item.id===job.id)+1:0;
    // Ahead: the running job's remaining time and every job queued before; then this job itself.
    let estimateMs:number|null=null;
    if(!parallel&&!job.finishedAt&&job.state!=='projecting') {
      const ahead=active.filter(item=>item.seq<job.seq&&item.id!==job.id&&item.state!=='projecting'),each=[...ahead,job].map(item=>{
        const average=averages[item.kind];
        if(average===undefined)return null;
        return item.state==='processing'&&item.startedAt?Math.max(0,average-(Date.now()-item.startedAt.getTime())):average;
      });
      estimateMs=each.every(value=>value!==null)?each.reduce<number>((sum,value)=>sum+value!,0):null;
    }
    return {id:job.id,seq:job.seq,kind:job.kind,state:job.state,position,positionScope:parallel?'kind':'queue',estimateMs,createdAt:job.createdAt.toISOString(),
      startedAt:iso(job.startedAt),finishedAt:iso(job.finishedAt),
      ...(job.totalUnits!==undefined&&job.totalUnits!==null?{progress:{completed:job.completedUnits??0,total:job.totalUnits}}:{}),
      ...(job.state==='complete'&&job.result!==null?{result:job.result}:{}),
      ...(job.state==='complete'&&job.delivery!==null&&job.deliveryExpiresAt!==null&&job.deliveryExpiresAt.getTime()>Date.now()?{deliveryAvailable:true}:{}),
      ...(job.error?{error:job.error}:{})};
  }

  /** Starts the worker unless it runs; it takes jobs until none waits. */
  kick() {
    if(!this.workerEnabled||this.stopped)return;
    void this.finalizeReady();
    void this.publishPresence();
    for(const slot of this.slots)if(!slot.draining&&Date.now()>=slot.retryAt)void this.drain(slot);
  }
  private claimHandlers() {
    return Object.fromEntries([...this.handlers.keys()].filter(kind=>(!this.workerKinds||this.workerKinds.has(kind))&&
      (this.importCore?.ready!==false||!['players-import','build-import'].includes(kind)))
      .map(kind=>[kind,this.recoveryVersions.get(kind)??null]));
  }
  private async publishPresence() {
    if(!this.nodeId||!this.store.workerPresence||this.presencePending)return;
    this.presencePending=true;
    try {
      const state=this.localRead?.enabled?await this.localRead.status():null;
      const ready=!this.stopped&&!!this.handlers.size&&!!state&&['current','updating'].includes(state.state);
      await this.store.workerPresence({nodeId:this.nodeId,workerId:this.workerId,handlers:this.claimHandlers(),ready});
      this.preferredReady=ready;
    } catch {this.preferredReady=false;/* A missing heartbeat expires in Core; it never grants a job lease. */}
    finally {this.presencePending=false;}
  }
  private async finalizeReady() {
    if(this.finalizing)return;
    this.finalizing=true;
    try {
      for(const job of await this.store.finalizeProjections(new Date()))await this.notifications?.finished(job,job.result,null);
    } catch(reason) {
      if(Date.now()-this.lastProjectionLog>60_000) {
        this.logger.warn(`Projection completion deferred (${failureCode(reason)})`);this.lastProjectionLog=Date.now();
      }
    } finally {this.finalizing=false;}
  }
  /** Resolves once the worker has nothing left (tests). */
  async idle() {while(this.slots.some(slot=>slot.draining)||(await this.store.active()).length)await new Promise(resolve=>setTimeout(resolve,5));}

  private keepLease(job:ClaimedJob) {
    const state={lost:false,stop:()=>{}};
    if(!job.lease)return state;
    let pending=false,stopped=false;
    const timer=setInterval(()=>{
      if(pending||stopped)return;
      pending=true;
      void this.store.heartbeat(job.lease!).then(current=>{if(!current)state.lost=true;})
        // A player transaction may briefly lock its job row. A transport/query
        // failure alone is not proof that another worker owns the lease.
        .catch(()=>{}).finally(()=>{pending=false;});
    },JOB_HEARTBEAT_MS);
    timer.unref();
    state.stop=()=>{stopped=true;clearInterval(timer);};
    return state;
  }

  private async drain(slot:WorkerSlot) {
    slot.draining=true;
    try {
      for(;;) {
        // A DB outage after the handler committed must not lose its result or execute the import again.
        if(slot.pendingFinish){await slot.pendingFinish();slot.pendingFinish=null;}
        if(this.stopped)break;
        if(this.nodeId&&this.nodeId===this.preferredNode&&!this.preferredReady)break;
        const job=await this.store.claim(new Date(),{workerId:this.workerId,
          handlers:this.claimHandlers(),streamKinds:[...this.streamHandlers.keys()],nodeId:this.nodeId,preferredNode:this.preferredNode});
        slot.failures=0;slot.retryAt=0;slot.lastFailureLog=0;
        if(!job)break;
        const heartbeat=this.keepLease(job);slot.stopActiveLease=heartbeat.stop;
        // Process deaths never reach retry(). Stop a crash loop too, while
        // successful durable profile progress resets this budget in withJobUnit.
        if(isResumableImport(job.kind)&&job.recoveryVersion&&job.lease&&
          (job.attempts??0)-(job.retryBaseline??0)>QUEUE_ATTEMPTS_WITHOUT_PROGRESS) {
          const paused=await this.store.quarantine(job.id,'AttemptsExhausted',job.lease);
          heartbeat.stop();slot.stopActiveLease=null;
          await this.notifications?.importInterrupted(paused,'AttemptsExhausted');
          continue;
        }
        if(job.recoveryVersion&&(job.attempts??0)>1)await this.notifications?.importInterrupted(job,job.lastErrorCode??'LeaseExpired',true);
        const handler=this.handlers.get(job.kind);
        let result:unknown=null,delivery:unknown=null,error:JobError|null=null;
        let retryable=false;
        let errorCode:string|undefined;
        try {
          if(!handler)throw new ServiceUnavailableException('This operation is not available');
          await this.abuse?.assertAllowed(job.ip??'unknown');
          const execution:JobExecution|undefined=job.recoveryVersion&&job.lease?{
            unit:(key,inputHash,advance=false)=>({lease:job.lease!,key,inputHash,advance,...(job.projectionFingerprint?{projectionFingerprint:job.projectionFingerprint}:{})}),
            setTotal:total=>this.store.setTotal(job.lease!,total),
            record:(unit,value)=>this.store.recordUnit(unit,value),
          }:undefined;
          const context={ip:job.ip??'unknown',...(execution?{execution}:{})},streamHandler=this.streamHandlers.get(job.kind);
          result=job.payloadSource&&streamHandler?await streamHandler(job.payloadSource,context):await handler(job.payload,context);
          if(heartbeat.lost)throw new JobLeaseLostError();
          if(isQueueHandlerDelivery(result)) {delivery=result.delivery;result=result.result;}
        } catch(reason) {
          if(reason instanceof JobLeaseLostError)throw reason;
          error=jobError(reason);
          errorCode=failureCode(reason);
          retryable=error.status>=500||error.status===429;
          if(reason instanceof UploadViolation&&this.abuse) {
            try {error.data={...error.data,...await this.abuse.violation(job.ip??'unknown')};}
            catch(blocked) {error=jobError(blocked);}
          }
          // ORM errors may embed the uploaded capture and tokens in their stack/message. Never log payloads.
          if(error.status>=500)this.logger.error(`${job.kind} #${job.seq} failed (${failureCode(reason)})`);
        }
        const finishedAt=new Date();
        slot.pendingFinish=async()=>{
          const delay=Math.min(300_000,2000*2**Math.min((job.attempts??1)-1,8))+Math.floor(Math.random()*1000);
          if(error&&retryable&&job.recoveryVersion&&job.lease) {
            const state=await this.store.retry(job.lease,delay,errorCode);
            await this.notifications?.importInterrupted(state==='quarantined'?(await this.store.get(job.id))!:job,errorCode??'Error');
          } else {
            try {
              const outcome=await this.store.finish(job.id,error?'failed':'complete',error?null:result,error?null:delivery,error,finishedAt,job.lease);
              if(outcome!=='projecting')await this.notifications?.finished(job,result,error);
            } catch(reason) {
              if(!(reason instanceof JobPartialFailureError)||!job.lease)throw reason;
              if(error&&error.status<500&&error.status!==429) {
                const paused=await this.store.quarantine(job.id,errorCode??'PartialValidationFailure',job.lease);
                await this.notifications?.importInterrupted(paused,errorCode??'PartialValidationFailure');
                heartbeat.stop();slot.stopActiveLease=null;
                return;
              }
              const state=await this.store.retry(job.lease,delay,errorCode??'JobPartialFailureError');
              await this.notifications?.importInterrupted(state==='quarantined'?(await this.store.get(job.id))!:job,errorCode??'JobPartialFailureError');
            }
          }
          heartbeat.stop();slot.stopActiveLease=null;
        };
      }
    } catch(reason) {
      if(reason instanceof JobLeaseLostError) {
        slot.pendingFinish=null;slot.stopActiveLease?.();slot.stopActiveLease=null;
        slot.retryAt=Date.now()+POLL_MS;
        return;
      }
      slot.failures++;
      slot.retryAt=Date.now()+Math.min(30_000,2000*2**Math.min(slot.failures-1,4));
      if(!slot.lastFailureLog||Date.now()-slot.lastFailureLog>=60_000){
        this.logger.error(`Queue worker stopped (${failureCode(reason)}); retry scheduled`);slot.lastFailureLog=Date.now();
      }
    } finally {slot.draining=false;}
  }

  private async prune() {
    await this.store.expireStale().catch(()=>this.logger.warn('Expired queue job cleanup failed'));
    await this.abuse?.cleanup().catch(()=>this.logger.warn('Abuse counter cleanup failed'));
    await this.store.prune(RECENT_JOBS_PER_REQUESTER).catch(error=>this.logger.warn(`Queue cleanup failed: ${String(error)}`));
  }
}

function averagesOf(finished:StoredJob[]) {
  const sums:Partial<Record<JobKind,{total:number;count:number}>>={};
  for(const job of finished) {
    // Failures end early (a bad file): only completed jobs tell how long one takes.
    const ms=job.state==='complete'?duration(job):null;
    if(ms===null)continue;
    const entry=sums[job.kind]??={total:0,count:0};entry.total+=ms;entry.count++;
  }
  return Object.fromEntries(Object.entries(sums).map(([kind,entry])=>[kind,Math.round(entry!.total/entry!.count)])) as Partial<Record<JobKind,number>>;
}

/** The answer the operation would have given directly: status, message and the extra fields of its HttpException. */
function jobError(reason:unknown):JobError {
  if(reason instanceof HttpException) {
    const response=reason.getResponse(),status=reason.getStatus();
    if(typeof response==='string')return {status,message:response};
    const {message,statusCode:_statusCode,error:_error,...data}=response as Record<string,unknown>;
    const text=Array.isArray(message)?message.join('; '):typeof message==='string'?message:reason.message;
    return Object.keys(data).length?{status,message:text,data}:{status,message:text};
  }
  return {status:500,message:'The operation failed on the server'};
}

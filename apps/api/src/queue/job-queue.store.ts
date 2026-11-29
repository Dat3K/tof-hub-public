import {Prisma,type PrismaClient} from '@prisma/client';
import {randomUUID} from 'node:crypto';
import {ConflictException,HttpException,ServiceUnavailableException} from '@nestjs/common';
import {binaryPayloadParts,binaryPayloadSource,type BinaryPayloadSource,DATABASE_BINARY_PART_BYTES,DATABASE_BINARY_TRANSACTION_TIMEOUT_MS,readBinaryPayload} from '../database/binary-payload';
import {JOB_LEASE_MS,JobLeaseLostError,JobPartialFailureError,JobUnitMismatchError,lockJobLease,withJobUnit,type JobLease,type JobUnit} from '../database/job-unit';

export const QUEUE_PAYLOAD_BUDGET=128*1024*1024;
export const QUEUE_RETAINED_JOBS=21;
export const QUEUE_ATTEMPTS_WITHOUT_PROGRESS=8;
export const isResumableImport=(kind:string)=>kind==='players-import'||kind==='build-import';
const quarantineError:JobError={status:503,message:'Processing paused for operator review. The accepted file and committed progress are retained.'};
const safeCode=(code:string)=>/^[A-Za-z][A-Za-z0-9_ ]{0,127}$/.test(code)?code:'ImportError';
function assertAdmission(active:{ipHash:string;state:string;bytes:number}[],ipHash:string,bytes:number) {
  if(bytes>64*1024*1024)throw new HttpException('Queue payload exceeds limit',413);
  if(active.some(row=>row.ipHash===ipHash&&['queued','processing','projecting'].includes(row.state)))throw new HttpException('One operation at a time: wait for your queued one to finish',429);
  if(active.length>=QUEUE_RETAINED_JOBS||active.filter(row=>row.state==='queued').length>=20||active.reduce((sum,row)=>sum+row.bytes,bytes)>QUEUE_PAYLOAD_BUDGET)throw new ServiceUnavailableException('The queue is full, try again in a minute');
}

import {QUEUE_KINDS,type QueueJobError,type QueueKind,type QueueState} from '@tof-hub/contracts';

/** Heavy operations of the shared queue (docs/architecture/job-queue.md); the API contract is in @tof-hub/contracts. */
export const JOB_KINDS=QUEUE_KINDS;
export type JobKind=QueueKind;
export type JobState=QueueState;
export type JobError=QueueJobError;
export interface StoredJob {
  id:string;seq:number;kind:JobKind;state:JobState;ipHash:string;ip:string|null;result:unknown;delivery:unknown;deliveryExpiresAt:Date|null;error:JobError|null;
  createdAt:Date;startedAt:Date|null;finishedAt:Date|null;
  requestKey?:string|null;requestHash?:string|null;recoveryVersion?:string|null;workerId?:string|null;leaseVersion?:number;
  leaseUntil?:Date|null;heartbeatAt?:Date|null;attempts?:number;nextRetryAt?:Date|null;completedUnits?:number;totalUnits?:number|null;
  lastErrorCode?:string|null;
  projectionFingerprint?:string|null;
  retryBaseline?:number;quarantinedAt?:Date|null;replacementJobId?:string|null;archiveSha256?:string|null;replayedFromJobId?:string|null;
}
export interface ClaimedJob extends StoredJob {payload:Buffer;payloadSource?:BinaryPayloadSource;lease?:JobLease}
export interface QueueInsert {id:string;kind:JobKind;ipHash:string;ip:string;payload:Buffer;requestKey?:string;requestHash?:string;recoveryVersion?:string;projectionFingerprint?:string}
export interface QueueClaimOptions {workerId:string;handlers:Partial<Record<JobKind,string|null>>;streamKinds?:JobKind[];nodeId?:string;preferredNode?:string}
export interface QueueWorkerPresence {nodeId:string;workerId:string;handlers:Partial<Record<JobKind,string|null>>;ready:boolean}
export type QueueRecoveryStatus=Pick<StoredJob,'id'|'seq'|'kind'|'state'|'recoveryVersion'|'attempts'|'retryBaseline'|'quarantinedAt'|
  'completedUnits'|'totalUnits'|'lastErrorCode'>&{bytes:number};

function sameRequest(job:StoredJob,requestHash:string) {
  if(job.requestHash!==requestHash)throw new ConflictException('Idempotency key was already used with another payload');
  return job;
}

/** Where jobs live: Postgres when configured, otherwise this process' memory (local runs, tests). */
export interface QueueStore {
  policy?():Promise<{maxRunning:number;perKind:number}>;
  reusableBuild?(ipHash:string,requestHash:string,recoveryVersion?:string,projectionFingerprint?:string):Promise<StoredJob|null>;
  insert(job:QueueInsert):Promise<StoredJob>;
  findRequest(ipHash:string,kind:JobKind,key:string,requestHash:string):Promise<StoredJob|null>;
  get(id:string):Promise<StoredJob|null>;
  /** Queued and processing jobs, oldest first. */
  active():Promise<StoredJob[]>;
  /** Finished jobs since `since`, newest first. */
  finished(since:Date,limit:number):Promise<StoredJob[]>;
  /** The oldest queued job, now processing; null when none waits. */
  claim(now:Date,options?:QueueClaimOptions):Promise<ClaimedJob|null>;
  workerPresence?(value:QueueWorkerPresence):Promise<void>;
  heartbeat(lease:JobLease):Promise<boolean>;
  retry(lease:JobLease,delayMs:number,errorCode?:string):Promise<'queued'|'quarantined'>;
  quarantine(id:string,code:string,lease?:JobLease):Promise<StoredJob>;
  resume(id:string,recoveryVersion:string,projectionFingerprint?:string):Promise<StoredJob>;
  replay(id:string,recoveryVersion:string,projectionFingerprint?:string):Promise<StoredJob>;
  recoveryStatus():Promise<QueueRecoveryStatus[]>;
  setTotal(lease:JobLease,total:number):Promise<void>;
  recordUnit(unit:JobUnit,result:unknown):Promise<void>;
  finish(id:string,state:'complete'|'failed',result:unknown,delivery:unknown,error:JobError|null,now:Date,lease?:JobLease):Promise<void|'projecting'>;
  finalizeProjections(now:Date):Promise<StoredJob[]>;
  /** Return and clear a result intended for the submitting page, if it has not expired. */
  takeDelivery(id:string,ipHash:string,now:Date):Promise<unknown|null>;
  /** Mark interrupted processing jobs older than one hour failed without replaying writes. */
  expireStale():Promise<number>;
  /** Keep only the newest `limit` finished jobs, with results, per requester. */
  prune(limit:number):Promise<void>;
}

export class MemoryQueueStore implements QueueStore {
  constructor(private readonly maxRunning=1) {}
  async policy() {return {maxRunning:this.maxRunning,perKind:1};}
  private readonly jobs=new Map<string,StoredJob&{payload:Buffer|null}>();
  private seq=0;
  private readonly units=new Map<string,{hash:string;result:unknown}>();
  async reusableBuild(ipHash:string,requestHash:string,recoveryVersion?:string,projectionFingerprint?:string) {
    const job=[...this.jobs.values()].reverse().find(row=>row.kind==='build-import'&&row.ipHash===ipHash&&row.requestHash===requestHash&&
      (row.recoveryVersion??null)===(recoveryVersion??null)&&(row.projectionFingerprint??null)===(projectionFingerprint??null)&&!row.quarantinedAt&&
      (['queued','processing','projecting'].includes(row.state)||(row.state==='complete'&&row.delivery!==null&&!!row.deliveryExpiresAt&&row.deliveryExpiresAt.getTime()>Date.now())));
    return job?strip(job):null;
  }
  async findRequest(ipHash:string,kind:JobKind,key:string,requestHash:string) {
    const row=[...this.jobs.values()].find(row=>row.ipHash===ipHash&&row.kind===kind&&row.requestKey===key);
    return row?sameRequest(strip(row),requestHash):null;
  }
  async insert(job:QueueInsert) {
    if(job.kind==='build-import'&&job.requestHash) {
      const previous=await this.reusableBuild(job.ipHash,job.requestHash,job.recoveryVersion,job.projectionFingerprint);
      if(previous)return previous;
    }
    if(job.requestKey) {
      const previous=[...this.jobs.values()].find(row=>row.ipHash===job.ipHash&&row.kind===job.kind&&row.requestKey===job.requestKey);
      if(previous)return sameRequest(strip(previous),job.requestHash!);
    }
    assertAdmission([...this.jobs.values()].filter(row=>row.payload!==null).map(row=>({...row,bytes:row.payload?.length??0})),job.ipHash,job.payload.length);
    const row={...job,seq:++this.seq,state:'queued' as JobState,result:null,delivery:null,deliveryExpiresAt:null,error:null,createdAt:new Date(),startedAt:null,finishedAt:null,
      workerId:null,leaseVersion:0,leaseUntil:null,heartbeatAt:null,attempts:0,retryBaseline:0,quarantinedAt:null,nextRetryAt:null,completedUnits:0,totalUnits:null};
    this.jobs.set(job.id,row);
    return strip(row);
  }
  async get(id:string) {const row=this.jobs.get(id);return row?strip(row):null;}
  async active() {return [...this.jobs.values()].filter(job=>['queued','processing','projecting'].includes(job.state)).sort((a,b)=>a.seq-b.seq).map(strip);}
  async finished(since:Date,limit:number) {
    return [...this.jobs.values()].filter(job=>job.finishedAt&&job.finishedAt>=since).sort((a,b)=>b.seq-a.seq).slice(0,limit).map(strip);
  }
  async claim(now:Date,options?:QueueClaimOptions):Promise<ClaimedJob|null> {
    if(options)for(const row of this.jobs.values()) {
      if(row.state==='processing'&&row.recoveryVersion&&row.leaseUntil&&row.leaseUntil.getTime()<=Date.now()) {
        Object.assign(row,{state:'queued',workerId:null,leaseUntil:null,leaseVersion:(row.leaseVersion??0)+1});
      }
    }
    const running=[...this.jobs.values()].filter(job=>job.state==='processing');
    if(running.length>=this.maxRunning)return null;
    const next=[...this.jobs.values()].filter(job=>job.state==='queued'&&(!job.nextRetryAt||job.nextRetryAt.getTime()<=Date.now())&&
      !running.some(current=>current.kind===job.kind)&&
      (!options||(job.kind in options.handlers&&(!job.recoveryVersion||job.recoveryVersion===options.handlers[job.kind])))).sort((a,b)=>a.seq-b.seq)[0];
    if(!next)return null;
    next.state='processing';next.startedAt??=now;
    if(options)Object.assign(next,{workerId:options.workerId,leaseVersion:(next.leaseVersion??0)+1,leaseUntil:new Date(Date.now()+JOB_LEASE_MS),
      heartbeatAt:new Date(),attempts:(next.attempts??0)+1,recoveryVersion:next.recoveryVersion??options.handlers[next.kind]??null,nextRetryAt:null});
    return {...strip(next),payload:next.payload??Buffer.alloc(0),...(options?{lease:{jobId:next.id,workerId:options.workerId,version:next.leaseVersion!}}:{})};
  }
  private leased(lease:JobLease) {
    const row=this.jobs.get(lease.jobId);
    if(!row||row.state!=='processing'||row.workerId!==lease.workerId||row.leaseVersion!==lease.version||!row.leaseUntil||row.leaseUntil.getTime()<=Date.now())throw new JobLeaseLostError();
    return row;
  }
  async heartbeat(lease:JobLease) {
    try {const row=this.leased(lease);row.leaseUntil=new Date(Date.now()+JOB_LEASE_MS);row.heartbeatAt=new Date();return true;}
    catch(error){if(error instanceof JobLeaseLostError)return false;throw error;}
  }
  async retry(lease:JobLease,delayMs:number,errorCode?:string) {
    const row=this.leased(lease);
    if(isResumableImport(row.kind)&&row.recoveryVersion&&(row.attempts??0)-(row.retryBaseline??0)>=QUEUE_ATTEMPTS_WITHOUT_PROGRESS) {
      await this.quarantine(row.id,errorCode??'AttemptsExhausted',lease);return 'quarantined' as const;
    }
    Object.assign(row,{state:'queued',workerId:null,leaseUntil:null,nextRetryAt:new Date(Date.now()+delayMs),lastErrorCode:errorCode??null});
    return 'queued' as const;
  }
  async quarantine(id:string,code:string,lease?:JobLease) {
    if(lease){if(lease.jobId!==id)throw new JobLeaseLostError();this.leased(lease);}
    const row=this.jobs.get(id);
    if(!row||!isResumableImport(row.kind)||!row.recoveryVersion||row.payload===null)throw new ConflictException('This job has no resumable accepted file');
    if(row.quarantinedAt)return strip(row);
    if(!['queued','processing','projecting'].includes(row.state))throw new ConflictException('This job cannot be quarantined');
    Object.assign(row,{state:'failed',finishedAt:new Date(),quarantinedAt:new Date(),error:quarantineError,
      workerId:null,leaseUntil:null,heartbeatAt:null,leaseVersion:(row.leaseVersion??0)+1,nextRetryAt:null,lastErrorCode:safeCode(code)});
    return strip(row);
  }
  async resume(id:string,recoveryVersion:string,projectionFingerprint?:string) {
    const row=this.jobs.get(id);
    if(!row?.quarantinedAt||!isResumableImport(row.kind)||row.state!=='failed'||row.payload===null)throw new ConflictException('This job is not retained for recovery');
    if(row.recoveryVersion!==recoveryVersion||(row.projectionFingerprint??null)!==(projectionFingerprint??null))throw new ConflictException('The installed handler is incompatible with this accepted file');
    assertAdmission([...this.jobs.values()].filter(item=>item.id!==id&&item.payload!==null).map(item=>({...item,bytes:item.payload?.length??0})),row.ipHash,row.payload.length);
    Object.assign(row,{state:'queued',finishedAt:null,quarantinedAt:null,error:null,workerId:null,leaseUntil:null,
      leaseVersion:(row.leaseVersion??0)+1,nextRetryAt:null,retryBaseline:row.attempts??0});
    return strip(row);
  }
  async recoveryStatus():Promise<QueueRecoveryStatus[]> {
    return [...this.jobs.values()].filter(row=>row.payload!==null).sort((a,b)=>a.seq-b.seq).slice(0,50).map(row=>({
      id:row.id,seq:row.seq,kind:row.kind,state:row.state,recoveryVersion:row.recoveryVersion,attempts:row.attempts,retryBaseline:row.retryBaseline,
      quarantinedAt:row.quarantinedAt,completedUnits:row.completedUnits,totalUnits:row.totalUnits,lastErrorCode:row.lastErrorCode,bytes:row.payload!.length}));
  }
  async replay(id:string,recoveryVersion:string,projectionFingerprint?:string) {
    const old=this.jobs.get(id);
    if(!recoveryVersion||!old?.quarantinedAt||!isResumableImport(old.kind)||old.payload===null||old.state!=='failed'||!old.requestKey||!old.requestHash||!old.ip)throw new ConflictException('This accepted file cannot be replayed');
    if(old.projectionFingerprint&&!projectionFingerprint)throw new ConflictException('This retained source import requires a projection-aware handler');
    const retained=[...this.jobs.values()].filter(row=>row.id!==id&&row.payload!==null);
    assertAdmission(retained.map(row=>({...row,bytes:row.payload!.length})),old.ipHash,old.payload.length);
    const nextId=randomUUID(),requestKey=old.requestKey,payload=old.payload,ip=old.ip;
    Object.assign(old,{payload:null,quarantinedAt:null,requestKey:null,ip:null,finishedAt:new Date(),replacementJobId:nextId});
    for(const key of this.units.keys())if(JSON.parse(key)[0]===id)this.units.delete(key);
    for(const row of this.jobs.values())if(row.replacementJobId===id)row.replacementJobId=nextId;
    await this.insert({id:nextId,kind:old.kind,ipHash:old.ipHash,ip,payload,requestKey,requestHash:old.requestHash,recoveryVersion,projectionFingerprint});
    const next=this.jobs.get(nextId)!;next.replayedFromJobId=id;next.archiveSha256=old.archiveSha256;
    return strip(next);
  }
  async setTotal(lease:JobLease,total:number) {
    const row=this.leased(lease);
    if(row.totalUnits!==null&&row.totalUnits!==undefined&&row.totalUnits!==total)throw new JobUnitMismatchError();
    row.totalUnits=total;
  }
  async recordUnit(unit:JobUnit,result:unknown) {
    const row=this.leased(unit.lease),key=JSON.stringify([unit.lease.jobId,unit.key]),previous=this.units.get(key);
    if(previous){if(previous.hash!==unit.inputHash)throw new JobUnitMismatchError();return;}
    this.units.set(key,{hash:unit.inputHash,result});if(unit.advance){row.completedUnits=(row.completedUnits??0)+1;row.retryBaseline=Math.max(0,(row.attempts??1)-1);}
  }
  async finish(id:string,state:'complete'|'failed',result:unknown,delivery:unknown,error:JobError|null,now:Date,lease?:JobLease) {
    if(lease)this.leased(lease);
    const row=this.jobs.get(id);
    if(lease&&lease.jobId!==id)throw new JobLeaseLostError();
    if(row?.workerId&&!lease)throw new JobLeaseLostError();
    if(row?.projectionFingerprint)throw new ServiceUnavailableException('Projection completion requires PostgreSQL');
    if(state==='failed'&&row?.recoveryVersion&&(row.replayedFromJobId||[...this.units.keys()].some(key=>JSON.parse(key)[0]===id)))throw new JobPartialFailureError();
    if(row)Object.assign(row,{state,result,delivery,deliveryExpiresAt:delivery===null?null:new Date(now.getTime()+60*60*1000),error,finishedAt:now,payload:null,ip:null,workerId:null,leaseUntil:null});
    for(const key of this.units.keys())if(JSON.parse(key)[0]===id)this.units.delete(key);
  }
  async takeDelivery(id:string,ipHash:string,now:Date) {
    const row=this.jobs.get(id);
    if(!row||row.ipHash!==ipHash||row.delivery===null||!row.deliveryExpiresAt||row.deliveryExpiresAt<=now)return null;
    const delivery=row.delivery;row.delivery=null;row.deliveryExpiresAt=null;return delivery;
  }
  async expireStale() {return 0;}
  async finalizeProjections(_now:Date):Promise<StoredJob[]> {return [];}
  async prune(limit:number) {
    const finishedByRequester=new Map<string,Array<StoredJob&{payload:Buffer|null}>>();
    for(const row of this.jobs.values()) {
      const replacement=row.replacementJobId?this.jobs.get(row.replacementJobId):null;
      if(row.quarantinedAt||replacement&&(!replacement.finishedAt||replacement.quarantinedAt||replacement.finishedAt.getTime()>=Date.now()-86_400_000))continue;
      if(row.finishedAt&&row.finishedAt.getTime()<Date.now()-86_400_000) {this.jobs.delete(row.id);continue;}
      if(row.deliveryExpiresAt&&row.deliveryExpiresAt<=new Date()) {row.delivery=null;row.deliveryExpiresAt=null;}
      if(!row.finishedAt)continue;
      const finished=finishedByRequester.get(row.ipHash)??[];
      finished.push(row);
      finishedByRequester.set(row.ipHash,finished);
    }
    for(const finished of finishedByRequester.values()) {
      finished.sort((a,b)=>b.seq-a.seq);
      for(const row of finished.slice(limit))if(!row.requestKey)this.jobs.delete(row.id);
    }
  }
}
const strip=({payload:_payload,...job}:StoredJob&{payload?:Buffer|null}):StoredJob=>({...job});

type Row={id:string;seq:number;kind:string;state:string;ipHash:string;ip:string|null;result:Prisma.JsonValue|null;delivery:Prisma.JsonValue|null;deliveryExpiresAt:Date|null;error:Prisma.JsonValue|null;
  createdAt:Date;startedAt:Date|null;finishedAt:Date|null};
const fromRow=(row:Row):StoredJob=>({...row,kind:row.kind as JobKind,state:row.state as JobState,error:row.error as unknown as JobError|null});
const COLUMNS={id:true,seq:true,kind:true,state:true,ipHash:true,ip:true,result:true,delivery:true,deliveryExpiresAt:true,error:true,createdAt:true,startedAt:true,finishedAt:true,
  requestKey:true,requestHash:true,recoveryVersion:true,projectionFingerprint:true,workerId:true,leaseVersion:true,leaseUntil:true,heartbeatAt:true,attempts:true,retryBaseline:true,quarantinedAt:true,replacementJobId:true,archiveSha256:true,replayedFromJobId:true,nextRetryAt:true,completedUnits:true,totalUnits:true,lastErrorCode:true} as const;

export class PrismaQueueStore implements QueueStore {
  constructor(private readonly prisma:PrismaClient) {}
  async reusableBuild(ipHash:string,requestHash:string,recoveryVersion?:string,projectionFingerprint?:string) {
    return this.findReusableBuild(this.prisma,ipHash,requestHash,recoveryVersion,projectionFingerprint);
  }
  private async findReusableBuild(client:Pick<PrismaClient,'queueJob'>,ipHash:string,requestHash:string,recoveryVersion?:string,projectionFingerprint?:string) {
    const row=await client.queueJob.findFirst({where:{kind:'build-import',ipHash,requestHash,recoveryVersion:recoveryVersion??null,
      projectionFingerprint:projectionFingerprint??null,quarantinedAt:null,OR:[{state:{in:['queued','processing','projecting']}},
        {state:'complete',delivery:{not:Prisma.DbNull},deliveryExpiresAt:{gt:new Date()}}]},orderBy:{seq:'desc'},select:COLUMNS});
    return row?fromRow(row):null;
  }
  async policy() {
    const [policy]=await this.prisma.$queryRaw<{maxRunning:number}[]>`SELECT max_running AS "maxRunning" FROM queue_runtime_policy WHERE singleton`;
    if(!policy)throw new Error('Queue concurrency policy is missing');
    return {...policy,perKind:1};
  }
  async findRequest(ipHash:string,kind:JobKind,key:string,requestHash:string) {
    const row=await this.prisma.queueJob.findUnique({where:{ipHash_kind_requestKey:{ipHash,kind,requestKey:key}},select:COLUMNS});
    return row?sameRequest(fromRow(row),requestHash):null;
  }
  async insert(job:QueueInsert) {
    return this.prisma.$transaction(async tx=>{
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(734921)`;
      if(job.kind==='build-import'&&job.requestHash) {
        const previous=await this.findReusableBuild(tx,job.ipHash,job.requestHash,job.recoveryVersion,job.projectionFingerprint);
        if(previous)return previous;
      }
      if(job.requestKey) {
        const previous=await tx.queueJob.findUnique({where:{ipHash_kind_requestKey:{ipHash:job.ipHash,kind:job.kind,requestKey:job.requestKey}},select:COLUMNS});
        if(previous)return sameRequest(fromRow(previous),job.requestHash!);
      }
      const active=await this.retained(tx);
      const {payload,...metadata}=job;
      assertAdmission(active,job.ipHash,payload.length);
      const chunked=payload.length>DATABASE_BINARY_PART_BYTES;
      const row=await tx.queueJob.create({data:{...metadata,state:'queued',
        ...(chunked?{payloadBytes:payload.length}:{payload:new Uint8Array(payload)})},select:COLUMNS});
      if(chunked)for(const part of binaryPayloadParts(payload)) {
        await tx.queueJobPayloadChunk.create({data:{jobId:job.id,...part},select:{part:true}});
      }
      return fromRow(row);
    },{timeout:DATABASE_BINARY_TRANSACTION_TIMEOUT_MS});
  }
  async get(id:string) {const row=await this.prisma.queueJob.findUnique({where:{id},select:COLUMNS});return row?fromRow(row):null;}
  async active() {
    return (await this.prisma.queueJob.findMany({where:{state:{in:['queued','processing','projecting']}},orderBy:{seq:'asc'},select:COLUMNS})).map(fromRow);
  }
  async finished(since:Date,limit:number) {
    return (await this.prisma.queueJob.findMany({where:{finishedAt:{gte:since}},orderBy:{seq:'desc'},take:limit,select:COLUMNS})).map(fromRow);
  }
  async claim(now:Date,options?:QueueClaimOptions):Promise<ClaimedJob|null> {
    const handlers=options?Object.entries(options.handlers):JOB_KINDS.map(kind=>[kind,null] as const);
    if(!handlers.length)return null;
    // Admission, claims and deployment share a lock. The Core policy bounds all
    // processes, while a partial unique index permits at most one job per kind.
    return this.prisma.$transaction(async tx=>{
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(734921)`;
      if(options)await tx.$executeRaw`
        UPDATE queue_jobs SET state='queued',worker_id=NULL,lease_until=NULL,lease_version=lease_version+1,last_error_code='LeaseExpired'
        WHERE id IN (SELECT id FROM queue_jobs WHERE state='processing' AND recovery_version IS NOT NULL
          AND lease_until<clock_timestamp() FOR UPDATE SKIP LOCKED)`;
      const [claimed]=await tx.$queryRaw<{id:string;size:number;chunked:boolean;inlinePayload:Uint8Array|null}[]>`
      WITH handlers(kind,version) AS (VALUES ${Prisma.join(handlers.map(([kind,version])=>Prisma.sql`(${kind}::text,${version}::text)`))}),
      candidate AS (SELECT j.id,h.version FROM queue_jobs j JOIN handlers h ON h.kind=j.kind
        WHERE j.state='queued' AND (j.next_retry_at IS NULL OR j.next_retry_at<=clock_timestamp())
          AND NOT EXISTS(SELECT 1 FROM queue_jobs running WHERE running.state='processing' AND running.kind=j.kind)
          AND (j.recovery_version IS NULL OR j.recovery_version=h.version)
          AND NOT EXISTS(SELECT 1 FROM queue_worker_controls c WHERE c.node_id=${options?.nodeId??null}::text
            AND (NOT c.claims_enabled OR (c.claims_until IS NOT NULL AND c.claims_until<=clock_timestamp())))
          AND NOT EXISTS(SELECT 1 FROM queue_worker_presence p WHERE p.node_id=${options?.preferredNode??null}::text
            AND p.node_id<>${options?.nodeId??null}::text AND p.ready_until>clock_timestamp()
            AND NOT EXISTS(SELECT 1 FROM queue_worker_controls c WHERE c.node_id=p.node_id
              AND (NOT c.claims_enabled OR (c.claims_until IS NOT NULL AND c.claims_until<=clock_timestamp())))
            AND p.handlers ? j.kind AND (j.recovery_version IS NULL OR p.handlers->>j.kind=j.recovery_version))
        ORDER BY j.seq LIMIT 1 FOR UPDATE OF j SKIP LOCKED)
      UPDATE queue_jobs j SET state='processing',started_at=COALESCE(j.started_at,${now}),
        worker_id=${options?.workerId??null}::text,lease_version=j.lease_version+1,
        lease_until=CASE WHEN ${!!options} THEN clock_timestamp()+${JOB_LEASE_MS}::int*interval '1 millisecond' ELSE NULL END,
        heartbeat_at=CASE WHEN ${!!options} THEN clock_timestamp() ELSE NULL END,
        attempts=j.attempts+1,next_retry_at=NULL,recovery_version=COALESCE(j.recovery_version,c.version)
      FROM candidate c WHERE j.id=c.id AND (SELECT count(*) FROM queue_jobs WHERE state='processing')
        < (SELECT max_running FROM queue_runtime_policy WHERE singleton)
      RETURNING j.id,COALESCE(j.payload_bytes,octet_length(j.payload),0) AS "size",j.payload_bytes IS NOT NULL AS "chunked",
        CASE WHEN octet_length(j.payload)<=${DATABASE_BINARY_PART_BYTES} THEN j.payload END AS "inlinePayload"`;
      if(!claimed)return null;
      const row=await tx.queueJob.findUniqueOrThrow({where:{id:claimed.id},select:COLUMNS});
      if(options?.streamKinds?.includes(row.kind as JobKind)) {
        // This reader uses the pool after claim commits, never its closed tx.
        // The accepted file remains retained until fenced completion; each
        // pass fetches at most one binary part, including legacy inline rows.
        const payloadSource=binaryPayloadSource(claimed.size,async(part,offset,length)=>{
          if(claimed.chunked)return (await this.prisma.queueJobPayloadChunk.findUnique({where:{jobId_part:{jobId:claimed.id,part}},select:{bytes:true}}))?.bytes;
          const [legacy]=await this.prisma.$queryRaw<{bytes:Uint8Array|null}[]>`
            SELECT substring(payload FROM ${offset+1}::int FOR ${length}::int) AS bytes FROM queue_jobs WHERE id=${claimed.id}`;
          return legacy?.bytes;
        });
        return {...fromRow(row),payload:Buffer.alloc(0),payloadSource,lease:{jobId:row.id,workerId:options.workerId,version:row.leaseVersion}};
      }
      const payload=claimed.inlinePayload?Buffer.from(claimed.inlinePayload):await readBinaryPayload(claimed.size,async(part,offset,length)=>{
        if(claimed.chunked) {
          return (await tx.queueJobPayloadChunk.findUnique({
            where:{jobId_part:{jobId:claimed.id,part}},select:{bytes:true},
          }))?.bytes;
        }
        // A job queued before the migration may still have one large inline value.
        const [legacy]=await tx.$queryRaw<{bytes:Uint8Array|null}[]>`
          SELECT substring(payload FROM ${offset+1}::int FOR ${length}::int) AS bytes FROM queue_jobs WHERE id=${claimed.id}`;
        return legacy?.bytes;
      });
      return {...fromRow(row),payload,...(options?{lease:{jobId:row.id,workerId:options.workerId,version:row.leaseVersion}}:{})};
    },{timeout:DATABASE_BINARY_TRANSACTION_TIMEOUT_MS});
  }
  async heartbeat(lease:JobLease) {
    const changed=await this.prisma.$executeRaw`
      UPDATE queue_jobs SET heartbeat_at=clock_timestamp(),lease_until=clock_timestamp()+${JOB_LEASE_MS}::int*interval '1 millisecond'
      WHERE id=${lease.jobId} AND state='processing' AND worker_id=${lease.workerId} AND lease_version=${lease.version} AND lease_until>clock_timestamp()`;
    return changed>0;
  }
  async workerPresence(value:QueueWorkerPresence) {
    if(!/^[a-z][a-z0-9_-]{0,63}$/.test(value.nodeId)||!value.workerId)throw new Error('Invalid worker presence');
    await this.prisma.$executeRaw`INSERT INTO queue_worker_presence(node_id,worker_id,handlers,ready_until)
      VALUES(${value.nodeId},${value.workerId},${JSON.stringify(value.handlers)}::jsonb,
        clock_timestamp()+${value.ready?12:0}::int*interval '1 second')
      ON CONFLICT(node_id) DO UPDATE SET worker_id=EXCLUDED.worker_id,handlers=EXCLUDED.handlers,
        ready_until=EXCLUDED.ready_until,heartbeat_at=clock_timestamp()`;
    await this.prisma.$executeRaw`DELETE FROM queue_worker_presence WHERE ready_until<clock_timestamp()-interval '1 day'`;
  }
  async retry(lease:JobLease,delayMs:number,errorCode?:string) {
    return this.prisma.$transaction(async tx=>{
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(734921)`;
      await lockJobLease(tx,lease);
      const row=await tx.queueJob.findUniqueOrThrow({where:{id:lease.jobId},select:COLUMNS});
      if(isResumableImport(row.kind)&&row.recoveryVersion&&row.attempts-row.retryBaseline>=QUEUE_ATTEMPTS_WITHOUT_PROGRESS) {
        await this.quarantineRow(tx,row,errorCode??'AttemptsExhausted','worker');return 'quarantined' as const;
      }
      await tx.$executeRaw`UPDATE queue_jobs SET state='queued',worker_id=NULL,lease_until=NULL,last_error_code=${errorCode??null}::text,
        next_retry_at=clock_timestamp()+${delayMs}::int*interval '1 millisecond' WHERE id=${lease.jobId}`;
      return 'queued' as const;
    });
  }
  private retained(tx:Prisma.TransactionClient) {
    return tx.$queryRaw<{id:string;ipHash:string;state:string;bytes:number}[]>`SELECT id,ip_hash AS "ipHash",state,
      COALESCE(payload_bytes,octet_length(payload),0) AS bytes FROM queue_jobs WHERE payload IS NOT NULL OR payload_bytes IS NOT NULL`;
  }
  private async validatePayload(tx:Prisma.TransactionClient,id:string,size:number) {
    const [row]=await tx.$queryRaw<{valid:boolean}[]>`SELECT payload_bytes IS NULL OR (
      (SELECT count(*) FROM queue_job_payload_chunks c WHERE c.job_id=j.id)=ceil(${size}::numeric/${DATABASE_BINARY_PART_BYTES}::numeric)
      AND (SELECT COALESCE(bool_and(c.part>=0 AND c.part<ceil(${size}::numeric/${DATABASE_BINARY_PART_BYTES}::numeric)
        AND octet_length(c.bytes)=LEAST(${DATABASE_BINARY_PART_BYTES}::int,${size}::int-c.part*${DATABASE_BINARY_PART_BYTES}::int)),false)
        FROM queue_job_payload_chunks c WHERE c.job_id=j.id)) AS valid FROM queue_jobs j WHERE id=${id}`;
    if(!row?.valid)throw new ConflictException('The accepted payload is incomplete; restore it from the archive before retrying');
  }
  private async quarantineRow(tx:Prisma.TransactionClient,row:Prisma.QueueJobGetPayload<{select:typeof COLUMNS}>,code:string,actor:'worker'|'operator') {
    const reason=safeCode(code);
    await tx.$executeRaw`UPDATE queue_jobs SET state='failed',finished_at=clock_timestamp(),quarantined_at=clock_timestamp(),
      error=${JSON.stringify(quarantineError)}::jsonb,worker_id=NULL,lease_until=NULL,heartbeat_at=NULL,
      lease_version=lease_version+1,next_retry_at=NULL,last_error_code=${reason} WHERE id=${row.id}`;
    await tx.queueJobControl.create({data:{jobId:row.id,action:'quarantine',actor,reasonCode:reason,leaseVersion:row.leaseVersion+1}});
    return fromRow(await tx.queueJob.findUniqueOrThrow({where:{id:row.id},select:COLUMNS}));
  }
  async quarantine(id:string,code:string,lease?:JobLease) {
    if(lease&&lease.jobId!==id)throw new JobLeaseLostError();
    return this.prisma.$transaction(async tx=>{
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(734921)`;
      await tx.$queryRaw`SELECT id FROM queue_jobs WHERE id=${id} FOR UPDATE`;
      if(lease)await lockJobLease(tx,lease);
      const row=await tx.queueJob.findUnique({where:{id},select:COLUMNS});
      if(!row||!isResumableImport(row.kind)||!row.recoveryVersion||!(await this.retained(tx)).some(job=>job.id===id))throw new ConflictException('This job has no resumable accepted file');
      if(row.quarantinedAt)return fromRow(row);
      if(!['queued','processing','projecting'].includes(row.state))throw new ConflictException('This job cannot be quarantined');
      return this.quarantineRow(tx,row,code,lease?'worker':'operator');
    },{maxWait:30_000,timeout:30_000});
  }
  async resume(id:string,recoveryVersion:string,projectionFingerprint?:string) {
    return this.prisma.$transaction(async tx=>{
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(734921)`;
      await tx.$queryRaw`SELECT id FROM queue_jobs WHERE id=${id} FOR UPDATE`;
      const row=await tx.queueJob.findUnique({where:{id},select:COLUMNS}),retained=await this.retained(tx);
      const payload=retained.find(job=>job.id===id);
      if(!row?.quarantinedAt||!isResumableImport(row.kind)||row.state!=='failed'||!payload)throw new ConflictException('This job is not retained for recovery');
      if(row.recoveryVersion!==recoveryVersion||row.projectionFingerprint!==(projectionFingerprint??null))throw new ConflictException('The installed handler is incompatible with this accepted file');
      await this.validatePayload(tx,id,payload.bytes);
      assertAdmission(retained.filter(job=>job.id!==id),row.ipHash,payload.bytes);
      await tx.$executeRaw`UPDATE queue_jobs SET state='queued',finished_at=NULL,quarantined_at=NULL,error=NULL,
        worker_id=NULL,lease_until=NULL,lease_version=lease_version+1,next_retry_at=NULL,retry_baseline=attempts WHERE id=${id}`;
      await tx.queueJobControl.create({data:{jobId:id,action:'retry',actor:'operator',reasonCode:'OperatorRetry',leaseVersion:row.leaseVersion+1}});
      return fromRow(await tx.queueJob.findUniqueOrThrow({where:{id},select:COLUMNS}));
    },{maxWait:30_000,timeout:30_000});
  }
  async recoveryStatus():Promise<QueueRecoveryStatus[]> {
    return this.prisma.$queryRaw`SELECT id,seq,kind,state,recovery_version AS "recoveryVersion",attempts,retry_baseline AS "retryBaseline",
      quarantined_at AS "quarantinedAt",completed_units AS "completedUnits",total_units AS "totalUnits",last_error_code AS "lastErrorCode",
      COALESCE(payload_bytes,octet_length(payload),0) AS bytes FROM queue_jobs WHERE payload IS NOT NULL OR payload_bytes IS NOT NULL ORDER BY seq LIMIT 50`;
  }
  /** Explicit operator repair across handler versions: revalidate the original
   * file instead of trusting receipts produced by another implementation. */
  async replay(id:string,recoveryVersion:string,projectionFingerprint?:string) {
    return this.prisma.$transaction(async tx=>{
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(734921)`;
      await tx.$queryRaw`SELECT id FROM queue_jobs WHERE id=${id} FOR UPDATE`;
      const row=await tx.queueJob.findUnique({where:{id},select:COLUMNS}),retained=await this.retained(tx);
      const payload=retained.find(item=>item.id===id);
      if(!recoveryVersion||!row?.quarantinedAt||!isResumableImport(row.kind)||row.state!=='failed'||!payload||!row.requestKey||!row.requestHash||!row.ip)throw new ConflictException('This accepted file cannot be replayed');
      if(row.projectionFingerprint&&!projectionFingerprint)throw new ConflictException('This retained source import requires a projection-aware handler');
      await this.validatePayload(tx,id,payload.bytes);
      assertAdmission(retained.filter(item=>item.id!==id),row.ipHash,payload.bytes);
      // Move the admission key, not the receipt ledger. Existing Core upload
      // identities still prevent source duplication during full revalidation.
      await tx.queueJob.update({where:{id},data:{requestKey:null}});
      const next=await tx.queueJob.create({data:{id:randomUUID(),kind:row.kind,ipHash:row.ipHash,ip:row.ip,state:'queued',
        requestKey:row.requestKey,requestHash:row.requestHash,archiveSha256:row.archiveSha256,replayedFromJobId:id,recoveryVersion,projectionFingerprint},select:COLUMNS});
      await tx.$executeRaw`UPDATE queue_projection_requirements SET job_id=${next.id} WHERE job_id=${id}`;
      const [storage]=await tx.$queryRaw<{chunked:boolean}[]>`SELECT payload_bytes IS NOT NULL AS chunked FROM queue_jobs WHERE id=${id}`;
      if(!storage.chunked&&payload.bytes>DATABASE_BINARY_PART_BYTES) {
        await tx.queueJob.update({where:{id:next.id},data:{payloadBytes:payload.bytes}});
        for(let offset=0,part=0;offset<payload.bytes;offset+=DATABASE_BINARY_PART_BYTES,part++)await tx.$executeRaw`
          INSERT INTO queue_job_payload_chunks(job_id,part,bytes)
            SELECT ${next.id},${part}::int,substring(payload FROM ${offset+1}::int FOR ${Math.min(DATABASE_BINARY_PART_BYTES,payload.bytes-offset)}::int)
            FROM queue_jobs WHERE id=${id}`;
      } else {
        await tx.$executeRaw`UPDATE queue_jobs target SET payload=source.payload,payload_bytes=source.payload_bytes
          FROM queue_jobs source WHERE target.id=${next.id} AND source.id=${id}`;
        await tx.$executeRaw`UPDATE queue_job_payload_chunks SET job_id=${next.id} WHERE job_id=${id}`;
      }
      await tx.$executeRaw`UPDATE queue_jobs SET payload=NULL,payload_bytes=NULL,ip=NULL,quarantined_at=NULL,finished_at=clock_timestamp(),
        replacement_job_id=${next.id},error=${JSON.stringify({status:503,message:'The retained file is being revalidated by the installed handler'})}::jsonb WHERE id=${id}`;
      await tx.queueJob.updateMany({where:{replacementJobId:id},data:{replacementJobId:next.id}});
      await tx.queueJobUnit.deleteMany({where:{jobId:id}});
      await tx.queueJobControl.create({data:{jobId:id,action:'replay',actor:'operator',reasonCode:'OperatorReplay',
        leaseVersion:row.leaseVersion,replacementJobId:next.id}});
      return fromRow(next);
    },{timeout:DATABASE_BINARY_TRANSACTION_TIMEOUT_MS,maxWait:30_000});
  }
  async setTotal(lease:JobLease,total:number) {
    await this.prisma.$transaction(async tx=>{
      await lockJobLease(tx,lease);
      const job=await tx.queueJob.findUniqueOrThrow({where:{id:lease.jobId},select:{totalUnits:true}});
      if(job.totalUnits!==null&&job.totalUnits!==total)throw new JobUnitMismatchError();
      await tx.queueJob.update({where:{id:lease.jobId},data:{totalUnits:total}});
    });
  }
  async recordUnit(unit:JobUnit,result:unknown) {
    await this.prisma.$transaction(tx=>withJobUnit(tx,unit,async()=>result));
  }
  async finish(id:string,state:'complete'|'failed',result:unknown,delivery:unknown,error:JobError|null,now:Date,lease?:JobLease) {
    if(lease&&lease.jobId!==id)throw new JobLeaseLostError();
    return this.prisma.$transaction(async tx=>{
      if(lease)await lockJobLease(tx,lease);
      if(state==='failed'&&((await tx.queueJob.findUnique({where:{id},select:{replayedFromJobId:true}}))?.replayedFromJobId||
        await tx.queueJobUnit.findFirst({where:{jobId:id},select:{jobId:true}})))throw new JobPartialFailureError();
      const guard=lease?Prisma.sql`AND worker_id=${lease.workerId} AND lease_version=${lease.version} AND lease_until>clock_timestamp()`
        :Prisma.sql`AND worker_id IS NULL`;
      const job=await tx.queueJob.findUniqueOrThrow({where:{id},select:{projectionFingerprint:true,totalUnits:true,completedUnits:true}});
      if(state==='complete'&&job.projectionFingerprint&&job.totalUnits!==null&&job.completedUnits!==job.totalUnits)throw new JobPartialFailureError();
      if(state==='complete'&&job.projectionFingerprint&&await tx.queueProjectionRequirement.count({where:{jobId:id}})) {
        const changed=await tx.$executeRaw`UPDATE queue_jobs SET state='projecting',worker_id=NULL,lease_until=NULL,heartbeat_at=NULL,
          result=${JSON.stringify(result??null)}::jsonb,delivery=${JSON.stringify(delivery??null)}::jsonb,delivery_expires_at=NULL,error=NULL
          WHERE id=${id} AND state='processing' ${guard}`;
        if(!changed)throw new JobLeaseLostError();
        return 'projecting' as const;
      }
      const changed=await tx.$executeRaw`
        UPDATE queue_jobs SET state=${state},finished_at=${now},payload=NULL,payload_bytes=NULL,ip=NULL,worker_id=NULL,lease_until=NULL,last_error_code=NULL,
          result=${JSON.stringify(result??null)}::jsonb,delivery=${JSON.stringify(delivery??null)}::jsonb,
          delivery_expires_at=${delivery===undefined||delivery===null?null:new Date(now.getTime()+60*60*1000)},error=${JSON.stringify(error)}::jsonb
        WHERE id=${id} AND state='processing' ${guard}`;
      if(!changed)throw new JobLeaseLostError();
      await this.clearAccepted(tx,id);
    });
  }
  private async clearAccepted(tx:Prisma.TransactionClient,id:string) {
    await tx.queueJobPayloadChunk.deleteMany({where:{jobId:id}});
    await tx.queueJobUnit.deleteMany({where:{jobId:id}});
    await tx.queueProjectionRequirement.deleteMany({where:{jobId:id}});
  }
  async finalizeProjections(now:Date):Promise<StoredJob[]> {
    return this.prisma.$transaction(async tx=>{
      // Lock the serving decision and its current publication for this short
      // completion transaction. Building-generation receipts alone never pass.
      const [publication]=await tx.$queryRaw<{consumerId:string;generation:string;fingerprint:string}[]>`
        SELECT consumer_id AS "consumerId",generation_id AS generation,fingerprint FROM public.lock_projection_serving_publication()`;
      if(!publication)return [];
      const jobs=await tx.$queryRaw<{id:string}[]>`SELECT j.id FROM queue_jobs j
        WHERE j.state='projecting' AND j.projection_fingerprint=${publication.fingerprint}
        AND NOT EXISTS(SELECT 1 FROM queue_projection_requirements q WHERE q.job_id=j.id AND NOT EXISTS
          (SELECT 1 FROM core_projection_receipts r WHERE r.event_id=q.event_id AND r.consumer_id=${publication.consumerId}
            AND r.generation_id=${publication.generation}::uuid))
        ORDER BY j.seq LIMIT 1 FOR UPDATE OF j SKIP LOCKED`;
      const completed:StoredJob[]=[];
      for(const {id} of jobs) {
        await tx.$executeRaw`UPDATE queue_jobs SET state='complete',finished_at=${now},payload=NULL,payload_bytes=NULL,ip=NULL,
          last_error_code=NULL,delivery_expires_at=CASE WHEN delivery IS NULL OR delivery='null'::jsonb THEN NULL
            ELSE ${new Date(now.getTime()+60*60*1000)}::timestamp END WHERE id=${id}`;
        await this.clearAccepted(tx,id);
        completed.push(fromRow(await tx.queueJob.findUniqueOrThrow({where:{id},select:COLUMNS})));
      }
      return completed;
    },{timeout:15_000,maxWait:15_000});
  }
  async takeDelivery(id:string,ipHash:string,now:Date) {
    return this.prisma.$transaction(async tx=>{
      const rows=await tx.$queryRaw<{delivery:Prisma.JsonValue|null}[]>`
        SELECT "delivery" FROM "queue_jobs"
        WHERE "id"=${id} AND "ip_hash"=${ipHash} AND "delivery" IS NOT NULL AND "delivery_expires_at">${now}
        FOR UPDATE`;
      const delivery=rows[0]?.delivery??null;
      if(delivery===null)return null;
      await tx.$executeRaw`UPDATE "queue_jobs" SET "delivery"=NULL,"delivery_expires_at"=NULL WHERE "id"=${id}`;
      return delivery;
    });
  }
  async expireStale() {
    // Never reset a live worker merely because another process started. Expired work fails, avoiding replayed writes.
    return this.prisma.$transaction(async tx=>{
      const expired=await tx.queueJob.updateManyAndReturn({
        where:{state:'processing',recoveryVersion:null,startedAt:{lt:new Date(Date.now()-60*60*1000)},OR:[{leaseUntil:null},{leaseUntil:{lt:new Date()}}]},select:{id:true},
        data:{state:'failed',finishedAt:new Date(),payload:null,payloadBytes:null,ip:null,workerId:null,leaseUntil:null,error:{status:503,message:'Interrupted job expired; submit a new capture'}},
      });
      await tx.queueJobPayloadChunk.deleteMany({where:{jobId:{in:expired.map(row=>row.id)}}});
      return expired.length;
    });
  }
  async prune(limit:number) {
    await this.prisma.queueJob.deleteMany({where:{quarantinedAt:null,finishedAt:{lt:new Date(Date.now()-86_400_000)}}});
    await this.prisma.$executeRaw`UPDATE "queue_jobs" SET "delivery"=NULL,"delivery_expires_at"=NULL
      WHERE "delivery_expires_at" IS NOT NULL AND "delivery_expires_at"<=${new Date()}`;
    await this.prisma.$executeRaw`
      DELETE FROM "queue_jobs"
      WHERE "id" IN (
        SELECT "id"
        FROM (
          SELECT "id", ROW_NUMBER() OVER (PARTITION BY "ip_hash" ORDER BY "seq" DESC) AS "requester_rank"
          FROM "queue_jobs"
          WHERE "state" IN ('complete', 'failed') AND request_key IS NULL AND quarantined_at IS NULL AND replacement_job_id IS NULL
        ) AS ranked_jobs
        WHERE "requester_rank" > ${limit}
      )`;
  }
}

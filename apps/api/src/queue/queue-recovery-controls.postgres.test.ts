// @vitest-environment node
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {PrismaPg} from '@prisma/adapter-pg';
import {PrismaClient} from '@prisma/client';
import {afterAll,afterEach,beforeAll,describe,expect,it,vi} from 'vitest';
import {createPrismaPool} from '../database/prisma-pool';
import {DATABASE_BINARY_PART_BYTES} from '../database/binary-payload';
import {JobLeaseLostError,JobPartialFailureError,withJobUnit} from '../database/job-unit';
import {JobQueueService,hashIp} from './job-queue.service';
import {PrismaQueueStore,QUEUE_ATTEMPTS_WITHOUT_PROGRESS,QUEUE_PAYLOAD_BUDGET} from './job-queue.store';
import {NotificationImportFiles} from '../notifications/notification-import-files';
import {NotificationsService} from '../notifications/notifications.service';

const url=process.env.TOF_HUB_TEST_DATABASE_URL;
const hash=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex');
const execute=promisify(execFile),root=path.resolve(__dirname,'../../../..');
describe.skipIf(!url)('Queue recovery controls on disposable PostgreSQL',()=>{
  const pool=createPrismaPool(url??'postgresql://localhost/unused_test',{max:6}),prisma=new PrismaClient({adapter:new PrismaPg(pool)}),store=new PrismaQueueStore(prisma);
  const ids:string[]=[],sources:string[]=[],archiveHashes:string[]=[];let serial=0;
  const metadata=(payload=Buffer.from('retained fixture'))=>{
    const id=randomUUID(),ip=`192.0.2.${++serial}`;ids.push(id);
    return {id,ip,ipHash:hashIp(ip),kind:'players-import' as const,requestKey:randomUUID(),requestHash:hash(payload),recoveryVersion:'fixture-v1',payload};
  };
  const claim=async(version='fixture-v1')=>(await store.claim(new Date(),{workerId:randomUUID(),handlers:{'players-import':version}}))!;
  beforeAll(()=>{if(!/\/[a-z0-9_]+_test(?:\?|$)/.test(url!))throw new Error('Disposable *_test database required');});
  afterEach(async()=>{
    // Explicit teardown of this test's fixtures only, including intentionally protected rows.
    await prisma.queueJob.updateMany({where:{id:{in:ids}},data:{quarantinedAt:null,replacementJobId:null}});
    await prisma.queueJob.deleteMany({where:{id:{in:ids}}});ids.length=0;
    await prisma.scoringRevision.deleteMany({where:{id:{in:sources}}});sources.length=0;
    await prisma.notificationImportFile.deleteMany({where:{sha256:{in:archiveHashes}}});archiveHashes.length=0;
    vi.unstubAllEnvs();
  });
  afterAll(async()=>{await prisma.$disconnect();await pool.end();});

  it('retains bytes and receipts across quarantine/history cleanup and resumes with a fenced new lease',async()=>{
    const input=metadata(randomBytes(2*DATABASE_BINARY_PART_BYTES+17));await store.insert(input);
    const first=await claim(),unit={lease:first.lease!,key:'profile:0',inputHash:hash('profile'),advance:true};
    const sourceId=`control:${randomUUID()}`;sources.push(sourceId);
    await prisma.$transaction(tx=>withJobUnit(tx,unit,async()=>{
      await tx.scoringRevision.create({data:{id:sourceId,fingerprint:'committed'}});return {stored:1};
    }));
    const paused=await store.quarantine(input.id,'OperatorQuarantine');
    expect(paused).toMatchObject({state:'failed',completedUnits:1,quarantinedAt:expect.any(Date)});
    expect(await store.heartbeat(first.lease!)).toBe(false);
    await expect(store.recordUnit({...unit,key:'stale-write'},{})).rejects.toBeInstanceOf(JobLeaseLostError);
    await prisma.queueJob.update({where:{id:input.id},data:{finishedAt:new Date(Date.now()-7*86_400_000)}});
    await store.prune(0);
    // Emulate the old release's unguarded history DELETE: the DB fence preserves the accepted job.
    expect(await prisma.queueJob.deleteMany({where:{id:input.id}})).toEqual({count:0});
    expect(await prisma.queueJobPayloadChunk.count({where:{jobId:input.id}})).toBe(3);
    expect(await prisma.queueJobUnit.count({where:{jobId:input.id}})).toBe(1);
    await expect(store.resume(input.id,'different-handler')).rejects.toMatchObject({status:409});
    await store.resume(input.id,'fixture-v1');
    const second=await claim();expect(hash(second.payload)).toBe(hash(input.payload));
    const replayed=await prisma.$transaction(tx=>withJobUnit(tx,{...unit,lease:second.lease!},async()=>{throw Error('must not rerun');}));
    expect(replayed).toEqual({stored:1});expect((await store.get(input.id))?.completedUnits).toBe(1);
    await store.finish(input.id,'complete',{stored:1},null,null,new Date(),second.lease);
    expect(await prisma.queueJobPayloadChunk.count({where:{jobId:input.id}})).toBe(0);
    expect(await prisma.queueJobUnit.count({where:{jobId:input.id}})).toBe(0);
    expect((await prisma.queueJobControl.findMany({where:{jobId:input.id},orderBy:{createdAt:'asc'}})).map(row=>row.action)).toEqual(['quarantine','retry']);
  });

  it('budgets failures since durable progress, rather than since the first claim',async()=>{
    const input=metadata();await store.insert(input);
    for(let attempt=1;attempt<=QUEUE_ATTEMPTS_WITHOUT_PROGRESS;attempt++) {
      const current=await claim();
      expect(await store.retry(current.lease!,0,'DatabaseError')).toBe(attempt===QUEUE_ATTEMPTS_WITHOUT_PROGRESS?'quarantined':'queued');
    }
    expect((await store.get(input.id))?.quarantinedAt).toBeInstanceOf(Date);
    await store.resume(input.id,'fixture-v1');
    for(let index=0;index<10;index++) {
      const current=await claim();
      await store.recordUnit({lease:current.lease!,key:`profile:${index}`,inputHash:hash(String(index)),advance:true},{saved:1});
      expect(await store.retry(current.lease!,0,'ConnectionError')).toBe('queued');
    }
    const last=await claim();await store.finish(last.id,'complete',{stored:10},null,null,new Date(),last.lease);
    expect(await store.get(input.id)).toMatchObject({state:'complete',completedUnits:10});
  });

  it('counts quarantined bytes against admission and enforces the bound for an older writer too',async()=>{
    const first=metadata(),second=metadata();
    for(const input of [first,second]) {
      const {payload,...fields}=input;void payload;
      // Synthetic metadata exercises the byte budget without allocating 128 MiB in the test process.
      await prisma.queueJob.create({data:{...fields,state:'queued',payloadBytes:QUEUE_PAYLOAD_BUDGET/2}});
    }
    await store.quarantine(first.id,'OperatorQuarantine');
    const refused=metadata(Buffer.from('x'));
    await expect(store.insert(refused)).rejects.toMatchObject({status:503});
    const {payload,...fields}=refused;
    await expect(prisma.queueJob.create({data:{...fields,state:'queued',payload:new Uint8Array(payload)}})).rejects.toThrow('budget');
    await prisma.queueJob.delete({where:{id:second.id}});
    await store.insert(refused);
    expect((await store.recoveryStatus()).map(row=>row.id).sort()).toEqual([first.id,refused.id].sort());
  });

  it('bounds retained job count even when most jobs were quarantined',async()=>{
    for(let index=0;index<20;index++)await store.insert(metadata(Buffer.from('x')));
    const running=await claim();await store.insert(metadata(Buffer.from('x')));
    await store.quarantine(running.id,'OperatorQuarantine');
    await store.quarantine(ids[1],'OperatorQuarantine');
    const extra=metadata(Buffer.from('x'));
    await expect(store.insert(extra)).rejects.toMatchObject({status:503});
    const {payload,...fields}=extra;
    await expect(prisma.queueJob.create({data:{...fields,state:'queued',payload:new Uint8Array(payload)}})).rejects.toThrow('budget');
    expect(await store.recoveryStatus()).toHaveLength(21);
  });

  it.each([false,true])('moves the original file into explicit revalidation, chunking a legacy inline value: %s',async legacy=>{
    const input=metadata(randomBytes(2*DATABASE_BINARY_PART_BYTES+17));
    if(legacy){const {payload,...fields}=input;await prisma.queueJob.create({data:{...fields,state:'queued',payload:new Uint8Array(payload)}});}
    else await store.insert(input);
    const original=await claim();
    await store.recordUnit({lease:original.lease!,key:'profile:0',inputHash:hash('old-unit'),advance:true},{saved:1});
    await store.quarantine(input.id,'OperatorQuarantine');
    const next=await store.replay(input.id,'fixture-v2');ids.push(next.id);
    expect(next.id).not.toBe(input.id);
    expect((await store.findRequest(input.ipHash,input.kind,input.requestKey,input.requestHash))?.id).toBe(next.id);
    expect(await prisma.queueJob.findUnique({where:{id:input.id},select:{payload:true,payloadBytes:true,quarantinedAt:true,replacementJobId:true}}))
      .toEqual({payload:null,payloadBytes:null,quarantinedAt:null,replacementJobId:next.id});
    expect(await prisma.queueJobUnit.count({where:{jobId:input.id}})).toBe(0);
    expect(await prisma.queueJobPayloadChunk.count({where:{jobId:next.id}})).toBe(3);
    const current=await claim('fixture-v2');expect(hash(current.payload)).toBe(hash(input.payload));expect(current.completedUnits).toBe(0);
    await expect(store.finish(current.id,'failed',null,null,{status:400,message:'Revalidation refused'},new Date(),current.lease))
      .rejects.toBeInstanceOf(JobPartialFailureError);
    const queue=new JobQueueService(store);
    try {
      expect((await queue.get(input.id,input.ip))?.id).toBe(next.id);
      expect(await queue.get(input.id,'198.51.100.99')).toBeNull();
      await store.finish(next.id,'complete',{stored:1},null,null,new Date(),current.lease);
      await store.prune(0);
      expect(await queue.get(input.id,input.ip)).toMatchObject({id:next.id,state:'complete',result:{stored:1}});
      expect(await prisma.queueJob.deleteMany({where:{id:input.id}})).toEqual({count:0});
    } finally {queue.onModuleDestroy();}
  });

  it('refuses an incomplete file without moving its key or discarding its remaining bytes',async()=>{
    const input=metadata(randomBytes(DATABASE_BINARY_PART_BYTES+17));await store.insert(input);
    const missing=await prisma.queueJobPayloadChunk.delete({where:{jobId_part:{jobId:input.id,part:1}}});
    await store.quarantine(input.id,'OperatorQuarantine');
    await expect(store.resume(input.id,'fixture-v1')).rejects.toMatchObject({status:409});
    await expect(store.replay(input.id,'fixture-v2')).rejects.toMatchObject({status:409});
    expect((await store.findRequest(input.ipHash,input.kind,input.requestKey,input.requestHash))?.id).toBe(input.id);
    expect((await store.get(input.id))?.quarantinedAt).toBeInstanceOf(Date);
    await prisma.queueJobPayloadChunk.create({data:missing});
    await store.resume(input.id,'fixture-v1');
    const current=await claim();expect(hash(current.payload)).toBe(hash(input.payload));
    await store.finish(current.id,'complete',null,null,null,new Date(),current.lease);
  });

  it('waits for an in-flight source commit before revoking that worker',async()=>{
    const input=metadata();await store.insert(input);const current=await claim();
    const sourceId=`control:${randomUUID()}`;sources.push(sourceId);
    let locked!:()=>void,release!:()=>void;
    const rowLocked=new Promise<void>(resolve=>{locked=resolve;}),canCommit=new Promise<void>(resolve=>{release=resolve;});
    const source=prisma.$transaction(tx=>withJobUnit(tx,{lease:current.lease!,key:'profile:0',inputHash:hash('transaction'),advance:true},async()=>{
      await tx.scoringRevision.create({data:{id:sourceId,fingerprint:'committed'}});locked();await canCommit;return {stored:1};
    }),{timeout:15_000});
    await rowLocked;
    const pause=store.quarantine(input.id,'OperatorQuarantine');
    try {
      let waiting=false;
      for(let until=Date.now()+3000;Date.now()<until&&!waiting;) {
        const result=await pool.query("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT id FROM queue_jobs WHERE id=%FOR UPDATE') AS waiting");
        waiting=result.rows[0].waiting;
        if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));
      }
      expect(waiting).toBe(true);
    } finally {release();await source;await pause;}
    expect(await store.get(input.id)).toMatchObject({state:'failed',completedUnits:1});
    expect((await prisma.scoringRevision.findUniqueOrThrow({where:{id:sourceId}})).fingerprint).toBe('committed');
    expect(await store.heartbeat(current.lease!)).toBe(false);
  });

  it('links an error to the canonical Telegram filename when the uploaded JSON has different whitespace',async()=>{
    const envelope={format:'tof-hub-players-sealed',ciphertext:randomUUID(),tag:'synthetic archive binding fixture'};
    const input=metadata(Buffer.from(JSON.stringify(envelope,null,2))),canonical=hash(JSON.stringify(envelope));
    expect(input.requestHash).not.toBe(canonical);archiveHashes.push(canonical);
    await store.insert(input);const current=await claim();
    await new NotificationImportFiles(prisma).add('players',envelope,'local',undefined,
      {lease:current.lease!,key:'archive',inputHash:hash('archive binding fixture')});
    expect((await store.get(input.id))?.archiveSha256).toBe(canonical);
    await store.quarantine(input.id,'OperatorQuarantine');
    vi.stubEnv('TELEGRAM_MODE','producer');vi.stubEnv('TELEGRAM_OWNER_ID','1000017');vi.stubEnv('TELEGRAM_BOT_TOKEN','fixture-token');
    const service=new NotificationsService(prisma),record=vi.spyOn(service,'record').mockResolvedValue();
    try {
      await service.importInterrupted(current,'OperatorQuarantine');
      expect(record.mock.calls[0][0].files).toEqual([{name:`players-${canonical}.tofplayers`,sha256:canonical}]);
    } finally {service.onModuleDestroy();}
    const next=await store.replay(input.id,'fixture-v2');ids.push(next.id);
    expect(next.archiveSha256).toBe(canonical);
  });

  it('runs the installed operator entry without starting an application worker or Telegram controller',async()=>{
    const input=metadata();await store.insert(input);
    const control=(...args:string[])=>execute(process.execPath,[path.join(root,'apps/api/dist/queue/queue-control.js'),...args],
      {cwd:root,windowsHide:true,env:{...process.env,DATABASE_URL:url,WISH_DB_DRIVER:'postgres',TELEGRAM_MODE:'off',
        GAME_DATA_ROOT:path.join(root,'apps/web/public/game-data')},timeout:20_000});
    const status=JSON.parse((await control('status')).stdout);
    expect(status).toContainEqual(expect.objectContaining({id:input.id,state:'queued',bytes:input.payload.length}));
    expect(Object.keys(status[0])).not.toContain('payload');expect(Object.keys(status[0])).not.toContain('ip');
    expect(JSON.parse((await control('quarantine',input.id)).stdout)).toMatchObject({id:input.id,state:'failed'});
    await expect(control('retry',input.id)).rejects.toMatchObject({code:1});
    expect((await store.get(input.id))?.quarantinedAt).toBeInstanceOf(Date);
    const next=JSON.parse((await control('replay',input.id)).stdout);ids.push(next.id);
    expect(next.id).not.toBe(input.id);expect(next.state).toBe('queued');
    expect((await store.get(next.id))?.recoveryVersion).toMatch(/^players-v1:[a-f0-9]{64}$/);
    expect((await store.get(input.id))?.replacementJobId).toBe(next.id);
    expect(await prisma.notificationEvent.count({where:{OR:ids.map(id=>({event:{path:['jobId'],equals:id}}))}})).toBe(0);
  },30_000);
});

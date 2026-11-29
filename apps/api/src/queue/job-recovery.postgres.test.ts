// @vitest-environment node
import {fork,type ChildProcess} from 'node:child_process';
import {constants,createCipheriv,createHash,generateKeyPairSync,publicEncrypt,randomBytes,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {Pool} from 'pg';
import {createPrismaPool} from '../database/prisma-pool';
import {PrismaPg} from '@prisma/adapter-pg';
import {PrismaClient} from '@prisma/client';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {PrismaQueueStore} from './job-queue.store';
import {JobLeaseLostError,JobPartialFailureError,JobUnitMismatchError,withJobUnit} from '../database/job-unit';
import {scanFixture} from '../import/scan-session.fixture';
import {IMPORT_KEY_ID} from '../import/sealed-envelope';
import {JobQueueService} from './job-queue.service';

const url=process.env.TOF_HUB_TEST_DATABASE_URL;
const root=path.resolve(__dirname,'../../../..');
const pair=generateKeyPairSync('rsa',{modulusLength:2048});
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
const jobs:string[]=[],children=new Set<ChildProcess>();
const fixtureRun=randomUUID().replaceAll('-','');
const fixtureName=`Recovery fixture ${fixtureRun} `;
const roleBase=BigInt('0x'+fixtureRun.slice(0,10))*10000n;
let captureNumber=0;
// A remote SSH-forwarded test DB has much higher RTT than the release's local Docker DB.
const PROCESS_TIMEOUT=Number(process.env.TOF_HUB_TEST_PROCESS_TIMEOUT_MS)||240_000;

function waitFor(child:ChildProcess,type:string,timeout=PROCESS_TIMEOUT):Promise<Record<string,unknown>> {
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{cleanup();reject(new Error(`Worker did not report ${type}`));},timeout);
    const message=(value:unknown)=>{
      const event=value as Record<string,unknown>;
      if(event.type===type){cleanup();resolve(event);}
      else if(event.type==='failed'){cleanup();reject(new Error(`Worker failed (${event.error})`));}
    };
    const exit=(code:number|null)=>{cleanup();reject(new Error(`Worker exited before ${type} (${code})`));};
    const cleanup=()=>{clearTimeout(timer);child.off('message',message);child.off('exit',exit);};
    child.on('message',message);child.once('exit',exit);
  });
}
function worker(capture:string,mode:'enqueue'|'worker',haltAfter?:number) {
  const child=fork(path.join(root,'scripts/deployment/tests/player-import-worker.cjs'),[],{
    cwd:root,execArgv:[],stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,
      QUEUE_WORKER_ENABLED:mode==='enqueue'?'false':'true',QUEUE_ADMISSION_ENABLED:'true',
      WISH_IMPORT_PRIVATE_KEY_PEM:pair.privateKey.export({type:'pkcs8',format:'pem'}).toString(),
      GAME_DATA_ROOT:path.join(root,'apps/web/public/game-data'),TELEGRAM_MODE:'off',
      TOF_TEST_MODE:mode,TOF_TEST_CAPTURE:capture,TOF_TEST_HALT_AFTER:String(haltAfter??0),
    },
  });
  children.add(child);child.once('exit',()=>children.delete(child));
  child.stderr?.resume();
  return child;
}
function capture1000() {
  const number=++captureNumber,base=roleBase+BigInt(number)*10000n;
  const profiles=Array.from({length:1000},(_,index)=>({uid:`13007${base+BigInt(index)}`,role_id:String(base+BigInt(index)),
    name:`${fixtureName}${number} ${index}`,level:null,cs:index===10?-25:null,max_cs:null,guild:null,title:null,properties:{},
    last_seen_at:'2026-11-27T00:00:00.000Z',profile_captured_at:'2026-11-27T00:00:00.000Z'}));
  const bundle={version:1,export_metadata:{exporter_name:'fixture',exporter_version:'2.0.0',scan:scanFixture('live')},
    observer:{uid:null,role_id:null,server_id:null},players:profiles};
  const key=randomBytes(32),nonce=randomBytes(12),format='tof-hub-players-sealed',cipher=createCipheriv('aes-256-gcm',key,nonce);
  cipher.setAAD(Buffer.from(`${format}:1:${IMPORT_KEY_ID}`));
  const ciphertext=Buffer.concat([cipher.update(JSON.stringify(bundle)),cipher.final()]);
  return {profiles,bytes:Buffer.from(JSON.stringify({format,version:1,key_id:IMPORT_KEY_ID,
    wrapped_key:publicEncrypt({key:pair.publicKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},key).toString('base64url'),
    nonce:nonce.toString('base64url'),ciphertext:ciphertext.toString('base64url'),tag:cipher.getAuthTag().toString('base64url')}))};
}

describe.skipIf(!url)('Durable player-import recovery on disposable PostgreSQL',()=>{
  let pool:Pool,prisma:PrismaClient,store:PrismaQueueStore;
  beforeAll(async()=>{
    if(!/\/[a-z0-9_]+_test(?:\?|$)/.test(url!))throw new Error('Disposable *_test database required');
    if(!fs.existsSync(path.join(root,'apps/api/dist/queue/job-queue.service.js')))throw new Error('Run pnpm build:api before the process crash test');
    pool=createPrismaPool(url!,{max:3});prisma=new PrismaClient({adapter:new PrismaPg(pool)});store=new PrismaQueueStore(prisma);
    expect(await store.active()).toEqual([]);
  });
  afterAll(async()=>{
    for(const child of children)child.kill();
    if(!prisma)return;
    await prisma.queueJob.updateMany({where:{id:{in:jobs}},data:{quarantinedAt:null,replacementJobId:null}});
    await prisma.queueJob.deleteMany({where:{id:{in:jobs}}});
    const identities=await prisma.player.findMany({where:{nickname:{startsWith:fixtureName}},select:{uid:true}});
    await prisma.negativeCombatScore.deleteMany({where:{uid:{in:identities.flatMap(p=>p.uid?[p.uid]:[])}}});
    await prisma.player.deleteMany({where:{nickname:{startsWith:fixtureName}}});
    await prisma.$disconnect();await pool.end();
  });
  const insert=async()=>{
    const id=randomUUID();jobs.push(id);
    await store.insert({id,kind:'players-import',ipHash:id,ip:'192.0.2.212',payload:Buffer.from('fixture'),recoveryVersion:'test-v1'});
    return (await store.claim(new Date(),{workerId:randomUUID(),handlers:{'players-import':'test-v1'}}))!;
  };

  it('serializes simultaneous retries into one accepted job and rejects a changed payload hash',async()=>{
    const key=randomUUID(),ipHash=randomUUID(),requestHash=sha('same file');
    const ids=Array.from({length:6},()=>randomUUID());jobs.push(...ids);
    const attempts=await Promise.all(ids.map(id=>store.insert({id,kind:'players-import',ipHash,ip:'192.0.2.213',
      payload:Buffer.from('same file'),requestKey:key,requestHash,recoveryVersion:'test-v1'})));
    expect(new Set(attempts.map(row=>row.id)).size).toBe(1);
    expect(await prisma.queueJob.count({where:{ipHash}})).toBe(1);
    await expect(store.insert({id:randomUUID(),kind:'players-import',ipHash,ip:'192.0.2.213',payload:Buffer.from('changed'),
      requestKey:key,requestHash:sha('changed'),recoveryVersion:'test-v1'})).rejects.toMatchObject({status:409});
    await prisma.queueJob.deleteMany({where:{ipHash}});
  },60_000);

  it('rolls back a source write with a failed unit, rejects old leases and mismatched receipts',async()=>{
    const first=await insert(),unit={lease:first.lease!,key:'fixture:1',inputHash:sha('one'),advance:true};
    const id='fixture:'+randomUUID();
    await expect(prisma.$transaction(tx=>withJobUnit(tx,unit,async()=>{
      await tx.scoringRevision.create({data:{id,fingerprint:'one'}});throw new Error('crash before receipt');
    }))).rejects.toThrow('crash before receipt');
    expect(await prisma.scoringRevision.findUnique({where:{id}})).toBeNull();
    expect(await prisma.queueJobUnit.count({where:{jobId:first.id}})).toBe(0);
    const result=await prisma.$transaction(tx=>withJobUnit(tx,unit,async()=>{
      await tx.scoringRevision.create({data:{id,fingerprint:'one'}});return {stored:1};
    }));
    expect(result).toEqual({stored:1});
    expect(await prisma.$transaction(tx=>withJobUnit(tx,unit,async()=>{throw new Error('must not run twice');}))).toEqual(result);
    await expect(store.finish(first.id,'failed',null,null,{status:400,message:'later policy failure'},new Date(),first.lease))
      .rejects.toBeInstanceOf(JobPartialFailureError);
    expect((await store.get(first.id))?.state).toBe('processing');
    expect(await prisma.queueJobUnit.count({where:{jobId:first.id}})).toBe(1);
    await expect(prisma.$transaction(tx=>withJobUnit(tx,{...unit,inputHash:sha('changed')},async()=>null))).rejects.toBeInstanceOf(JobUnitMismatchError);
    await prisma.$executeRaw`UPDATE queue_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=${first.id}`;
    expect(await store.claim(new Date(),{workerId:'incompatible',handlers:{'players-import':'other-version'}})).toBeNull();
    const second=await store.claim(new Date(),{workerId:'replacement',handlers:{'players-import':'test-v1'}});
    expect(second?.id).toBe(first.id);
    await expect(prisma.$transaction(tx=>withJobUnit(tx,{...unit,key:'fixture:2'},async()=>{
      await tx.scoringRevision.update({where:{id},data:{fingerprint:'stale'}});return null;
    }))).rejects.toBeInstanceOf(JobLeaseLostError);
    await expect(store.finish(first.id,'complete',null,null,null,new Date(),first.lease)).rejects.toBeInstanceOf(JobLeaseLostError);
    expect((await prisma.scoringRevision.findUniqueOrThrow({where:{id}})).fingerprint).toBe('one');
    await store.finish(second!.id,'complete',result,null,null,new Date(),second!.lease);
    await prisma.scoringRevision.delete({where:{id}});
  },60_000);

  it.each(['kill','quarantine','revalidate'] as const)('recovers the actual worker after 600 commits: %s',async action=>{
    const directory=path.join(root,'ignore/resumable-imports/process-fixture');fs.mkdirSync(directory,{recursive:true});
    const {profiles,bytes}=capture1000(),file=path.join(directory,`players-${action}.tofplayers`);fs.writeFileSync(file,bytes);
    const enqueue=worker(file,'enqueue'),accepted=await waitFor(enqueue,'enqueued');
    const id=String(accepted.id);jobs.push(id);
    const first=worker(file,'worker',600);
    await waitFor(first,'committed');
    const before=await store.get(id);
    expect(before).toMatchObject({state:'processing',completedUnits:600,totalUnits:1000});
    // UID normalization is part of the real importer; identify these test rows
    // by their unique fixture names instead of assuming raw UIDs survive it.
    expect(await prisma.player.count({where:{nickname:{in:profiles.map(p=>p.name)}}})).toBe(600);
    if(action!=='kill') {
      await store.quarantine(id,'OperatorQuarantine');
      expect(await store.heartbeat({jobId:id,workerId:before!.workerId!,version:before!.leaseVersion!})).toBe(false);
      expect(await store.active()).toEqual([]);
    }
    first.kill();
    await new Promise<void>(resolve=>{if(first.exitCode!==null)resolve();else first.once('exit',()=>resolve());});
    let recoveredId=id;
    if(action==='kill')await prisma.$executeRaw`UPDATE queue_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=${id}`;
    else if(action==='quarantine')await store.resume(id,before!.recoveryVersion!);
    else {
      // Simulate the installed repair having a new recovery fingerprint. Never
      // adopt the old unit results blindly across that protocol boundary.
      await prisma.queueJob.update({where:{id},data:{recoveryVersion:'retired-fixture-handler'}});
      await expect(store.resume(id,before!.recoveryVersion!)).rejects.toMatchObject({status:409});
      recoveredId=(await store.replay(id,before!.recoveryVersion!)).id;jobs.push(recoveredId);
      expect(await prisma.queueJobUnit.count({where:{jobId:id}})).toBe(0);
      expect(await prisma.queueJob.findUniqueOrThrow({where:{id},select:{payload:true,payloadBytes:true}})).toEqual({payload:null,payloadBytes:null});
    }
    // One-hour cleanup must never discard this accepted file, even during a long outage.
    await prisma.$executeRaw`UPDATE queue_jobs SET started_at=clock_timestamp()-interval '7 hours' WHERE id=${recoveredId}`;
    expect(await store.expireStale()).toBe(0);
    const row=await prisma.queueJob.findUniqueOrThrow({where:{id:recoveredId},select:{payload:true,payloadBytes:true}});
    expect(row.payload!==null||row.payloadBytes!==null).toBe(true);
    const second=worker(file,'worker');
    await waitFor(second,'done');
    const completed=await store.get(recoveredId);
    expect(completed).toMatchObject({state:'complete',completedUnits:1000,totalUnits:1000,attempts:action==='revalidate'?1:2,
      result:{total:1000,stored:action==='revalidate'?400:1000,duplicates:action==='revalidate'?600:0,rejected:0}});
    expect(await prisma.player.count({where:{nickname:{in:profiles.map(p=>p.name)}}})).toBe(1000);
    expect(await prisma.upload.count({where:{player:{nickname:{in:profiles.map(p=>p.name)}}}})).toBe(1000);
    expect(await prisma.queueJobUnit.count({where:{jobId:recoveredId}})).toBe(0);
    expect(await prisma.queueJob.findUniqueOrThrow({where:{id:recoveredId},select:{payload:true,payloadBytes:true}})).toEqual({payload:null,payloadBytes:null});
    const endpoint=new JobQueueService(store);
    try {expect(await endpoint.get(id,'192.0.2.211')).toMatchObject({id:recoveredId,state:'complete',progress:{completed:1000,total:1000}});}
    finally {endpoint.onModuleDestroy();}
  },PROCESS_TIMEOUT*2+30_000);
});

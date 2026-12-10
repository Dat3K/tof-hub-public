// @vitest-environment node
import 'reflect-metadata';
import {NestFactory} from '@nestjs/core';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createPrismaPool} from '../database/prisma-pool';
import {PrismaPg} from '@prisma/adapter-pg';
import {PrismaClient} from '@prisma/client';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import type {BuildCapture} from '@tof-hub/contracts';
import {PRISMA} from '../database/database.module';
import {JobLeaseLostError,JobUnitMismatchError,type JobUnit} from '../database/job-unit';
import {securityMiddleware} from '../security/http-security';
import type {AbuseService} from '../security/abuse.service';
import {ImportCoreController} from './import-core.controller';
import {ImportCoreClient} from './import-core-client';
import {PlayerStoreService} from './player-store.service';
import {PrismaPlayerStoreRepository} from './prisma-player-store.repository';
import {PrismaPlayerImportCoordinator} from './prisma-player-import';
import {loadScoringCatalog} from './scoring-catalog';
import {snapshotFromCapture} from './capture-snapshot';
import {projectionFingerprint} from '../ranking/projection/projection-config';

const url=process.env.TOF_HUB_TEST_DATABASE_URL;
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
describe.skipIf(!url)('Import Core: real HTTP and atomic PostgreSQL commits',()=>{
  const pool=createPrismaPool(url??'postgresql://localhost/disabled_test',{max:4}),db=new PrismaClient({adapter:new PrismaPg(pool)});
  const catalog=loadScoringCatalog()!,fingerprint=projectionFingerprint(catalog);
  let app:Awaited<ReturnType<typeof NestFactory.create>>,client:ImportCoreClient;
  const jobId=randomUUID(),workerId=randomUUID(),role=String(BigInt('0x'+randomUUID().replaceAll('-','').slice(0,9))),uid='13007'+role;
  const unit:JobUnit={lease:{jobId,workerId,version:1},key:'profile:0',inputHash:sha('profile:0:'+jobId),advance:true,projectionFingerprint:fingerprint};
  beforeAll(async()=>{
    if(!url||!['127.0.0.1','localhost'].includes(new URL(url).hostname)||!new URL(url).pathname.endsWith('_test'))throw new Error('Local isolated *_test database required');
    vi.stubEnv('APP_RELEASE','import-core-test');vi.stubEnv('PLAYER_IMPORT_WRITE_MODE','source');vi.stubEnv('RANKING_READ_MODE','local');
    vi.stubEnv('IMPORT_CORE_SERVER_ENABLED','true');vi.stubEnv('IMPORT_CORE_SECRET','s'.repeat(32));vi.stubEnv('DATABASE_ROLE','primary');
    await db.coreProjectionBudget.upsert({where:{singleton:true},create:{singleton:true,enabled:true},update:{enabled:true}});
    await db.queueRuntimePolicy.upsert({where:{singleton:true},create:{singleton:true,maxRunning:2},update:{maxRunning:2}});
    await db.queueJob.create({data:{id:jobId,kind:'players-import',state:'processing',ipHash:sha(jobId),workerId,leaseVersion:1,
      leaseUntil:new Date(Date.now()+120_000),projectionFingerprint:fingerprint,payload:new Uint8Array([1]),totalUnits:1}});
    class CoreTestModule {}
    app=await NestFactory.create({module:CoreTestModule,controllers:[ImportCoreController],providers:[{provide:PRISMA,useValue:db}]},{logger:['warn','error'],abortOnError:false});
    app.use(securityMiddleware({identity:(ip:string)=>ip} as AbuseService));
    app.setGlobalPrefix('api/v1');await app.listen(0,'127.0.0.1');
    // The test co-locates scoring and Core in one event loop; production uses separate processes.
    // Keep the read connection alive while the synchronous scoring phase prepares the commit.
    app.getHttpServer().keepAliveTimeout=65_000;
    vi.stubEnv('PLAYER_IMPORT_TRANSPORT','core-rpc');vi.stubEnv('PLAYER_IMPORT_CORE_ORIGIN',await app.getUrl());
    client=new ImportCoreClient();
  });
  afterAll(async()=>{
    client?.onModuleDestroy();await app?.close();await db.queueJob.deleteMany({where:{id:jobId}});
    await db.upload.deleteMany({where:{player:{uid}}});
    await db.player.deleteMany({where:{uid}});await db.$disconnect();await pool.end();vi.unstubAllEnvs();
  });
  it('stores all gear, progress and publication requirements, then replays a lost acknowledgement without recalculation',async()=>{
    const capture=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../../../../packages/contracts/src/__fixtures__/build-capture.json'),'utf8')) as BuildCapture;
    const snapshot=snapshotFromCapture(capture,catalog).snapshot;snapshot.player.uid=uid;snapshot.player.roleId=role;
    delete snapshot.player.totalRecharge;
    await db.player.create({data:{uid,roleId:role,totalRecharge:9007199254740993n,
      firstSeenAt:new Date(snapshot.capturedAt),lastSeenAt:new Date(snapshot.capturedAt)}});
    const coordinator=new PrismaPlayerImportCoordinator(db,{catalog,fingerprint},client);
    const service=new PlayerStoreService(new PrismaPlayerStoreRepository(db),catalog,coordinator);
    const result=await service.store(snapshot,{kind:'inspect',fileSha256:unit.inputHash,exporterName:'fixture',exporterVersion:'fixture',ipHash:sha('requester')},{jobUnit:unit})
      .catch(error=>{console.info('Import Core counters',client.getMetrics());throw error;});
    expect(await db.gearItem.count({where:{playerId:result.playerId}})).toBe(12);
    expect((await db.player.findUniqueOrThrow({where:{id:result.playerId}})).totalRecharge).toBe(9007199254740993n);
    expect((await db.queueJob.findUniqueOrThrow({where:{id:jobId}})).completedUnits).toBe(1);
    expect(await db.queueProjectionRequirement.count({where:{jobId}})).toBe(1);
    const replay=await coordinator.execute({uid},undefined,async()=>{throw new Error('Committed profile must not be recalculated');},unit);
    expect(replay).toEqual(result);expect(client.getMetrics().replays).toBe(1);
    // The acknowledgement may have been lost after commit: the original fence
    // is stale now, but the durable receipt must win before plan validation.
    expect(await client.commit({uid},{state:{player:null},version:null},[],result,unit)).toEqual(result);
    expect((await db.queueJob.findUniqueOrThrow({where:{id:jobId}})).completedUnits).toBe(1);
  },30_000);
  it('recovers and deduplicates the original build through HTTP without accepting another players card',async()=>{
    const capture=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../../../../packages/contracts/src/__fixtures__/build-capture.json'),'utf8')) as BuildCapture;
    const snapshot=snapshotFromCapture(capture,catalog).snapshot;
    const repairRole=String(BigInt('0x'+randomUUID().replaceAll('-','').slice(0,9))),repairUid='13007'+repairRole;
    snapshot.player.uid=repairUid;snapshot.player.roleId=repairRole;
    const ids:string[]=[],foreign=await db.player.create({data:{roleId:randomUUID(),nickname:'Foreign card fixture'}});
    const upload={kind:'build',fileSha256:sha(repairUid),exporterName:'fixture',exporterVersion:'2.3.1',ipHash:sha('requester')};
    const nextUnit=async()=>{
      if(ids.length)await db.queueJob.updateMany({where:{id:{in:ids},state:'processing'},data:{state:'complete',finishedAt:new Date()}});
      const id=randomUUID();ids.push(id);
      await db.queueJob.create({data:{id,kind:'build-import',state:'processing',ipHash:sha(id),workerId,leaseVersion:1,
        leaseUntil:new Date(Date.now()+120_000),projectionFingerprint:fingerprint,payload:new Uint8Array([1]),totalUnits:1}});
      return {lease:{jobId:id,workerId,version:1},key:'profile',inputHash:sha(repairUid),projectionFingerprint:fingerprint} satisfies JobUnit;
    };
    try {
      const service=new PlayerStoreService(new PrismaPlayerStoreRepository(db),null,new PrismaPlayerImportCoordinator(db,{catalog,fingerprint},client));
      const initial=await service.store({...snapshot,build:undefined},upload,{jobUnit:await nextUnit()});
      const foreignUpload=await db.upload.create({data:{...upload,playerId:foreign.id,fileSha256:sha('foreign:'+repairUid)}});
      const foreignBuild=await db.build.create({data:{playerId:foreign.id,uploadId:foreignUpload.id,capturedAt:new Date(snapshot.capturedAt),draft:{fixture:true}}});
      const invalidUnit=await nextUnit(),read=await client.read({uid:repairUid},upload,invalidUnit);
      if(!('read' in read))throw Error('Expected a fresh read');
      await expect(client.commit({uid:repairUid},read.read,[{method:'createUpload',args:[{...upload,playerId:initial.playerId},undefined],expectedId:null}],
        {playerId:initial.playerId,duplicate:true,gearStored:0,buildId:foreignBuild.id,stale:false},invalidUnit)).rejects.toBeInstanceOf(JobUnitMismatchError);
      const recovered=await service.store(snapshot,upload,{jobUnit:await nextUnit()});
      expect(recovered).toMatchObject({duplicate:true});expect(recovered.buildId).toBeTruthy();
      const repeated=await service.store(snapshot,upload,{jobUnit:await nextUnit()});
      expect(repeated.buildId).toBe(recovered.buildId);
      expect(await db.build.count({where:{playerId:initial.playerId}})).toBe(1);
    } finally {
      await db.queueJob.deleteMany({where:{id:{in:ids}}});
      await db.upload.deleteMany({where:{OR:[{playerId:foreign.id},{player:{uid:repairUid}}]}});
      await db.player.deleteMany({where:{OR:[{id:foreign.id},{uid:repairUid}]}});
    }
  },60_000);

  it('rereads and replans when a concurrent update changes the source version',async()=>{
    await db.queueJob.update({where:{id:jobId},data:{totalUnits:2}});
    let changed=false,planned=0;
    const transport={read:async(...args:Parameters<ImportCoreClient['read']>)=>{
      const result=await client.read(...args);
      if(!changed){changed=true;await db.player.update({where:{uid},data:{nickname:'Concurrent update'}});}
      return result;
    },commit:client.commit.bind(client)};
    const coordinator=new PrismaPlayerImportCoordinator(db,{catalog,fingerprint},transport);
    const result=await coordinator.execute({uid},undefined,async repository=>{
      planned++;const player=await repository.findPlayer({uid});
      await repository.updatePlayer(player!.id,{nickname:'Replanned update'});
      return {playerId:player!.id,duplicate:false,gearStored:0,buildId:null,stale:false};
    },{...unit,key:'profile:1',inputHash:sha('profile:1')});
    expect(planned).toBe(2);expect(client.getMetrics().conflicts).toBe(1);
    expect((await db.player.findUniqueOrThrow({where:{id:result.playerId}})).nickname).toBe('Replanned update');
    expect((await db.queueJob.findUniqueOrThrow({where:{id:jobId}})).completedUnits).toBe(2);
  });
  it('rejects a changed unit hash and refuses a cross-player delete without recording a receipt',async()=>{
    await expect(client.read({uid},undefined,{...unit,inputHash:sha('changed')})).rejects.toBeInstanceOf(JobUnitMismatchError);
    const next={...unit,key:'profile:2',inputHash:sha('profile:2')};
    const state=await client.read({uid},undefined,next);if(!('read' in state))throw new Error('Expected fresh state');
    const owner=state.read.state.player!.id,foreign=await db.player.create({data:{roleId:randomUUID()}});
    try {
      const item=await db.gearItem.findFirstOrThrow({where:{playerId:owner}});
      // Move an ID into another player's ownership after the snapshot to exercise the writer guard.
      await db.gearItem.update({where:{id:item.id},data:{playerId:foreign.id}});
      const refreshed=await client.read({uid},undefined,next);if(!('read' in refreshed))throw new Error('Expected fresh state');
      await expect(client.commit({uid},refreshed.read,[{method:'deleteGear',args:[[item.id]]}],
        {playerId:owner,duplicate:false,gearStored:0,buildId:null,stale:false},next)).rejects.toBeInstanceOf(JobUnitMismatchError);
      expect(await db.gearItem.count({where:{id:item.id,playerId:foreign.id}})).toBe(1);
      expect(await db.queueJobUnit.count({where:{jobId,key:next.key}})).toBe(0);
    } finally {await db.player.delete({where:{id:foreign.id}});}
  });
  it('fences an old worker even when it asks for an existing receipt',async()=>{
    await db.queueJob.update({where:{id:jobId},data:{workerId:randomUUID(),leaseVersion:2}});
    await expect(client.read({uid},undefined,unit)).rejects.toBeInstanceOf(JobLeaseLostError);
  });
});

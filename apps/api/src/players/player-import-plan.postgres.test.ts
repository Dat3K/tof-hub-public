// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {PrismaPg} from '@prisma/adapter-pg';
import {PrismaClient} from '@prisma/client';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {BuildCapture} from '@tof-hub/contracts';
import {PlayerStoreService,type StoreResult} from './player-store.service';
import {PrismaPlayerStoreRepository} from './prisma-player-store.repository';
import {PrismaPlayerImportCoordinator} from './prisma-player-import';
import {buildScoringCatalog} from './scoring-catalog';
import {snapshotFromCapture} from './capture-snapshot';
import {PrismaQueueStore} from '../queue/job-queue.store';
import {JobLeaseLostError} from '../database/job-unit';
import {projectionFingerprint} from '../ranking/projection/projection-config';

const url=process.env.TOF_HUB_TEST_DATABASE_URL;
const root=path.resolve(__dirname,'../../../..');
const data=path.join(root,'apps/web/public/game-data');
const page=JSON.parse(fs.readFileSync(path.join(data,'build-page.json'),'utf8'));
const catalog=buildScoringCatalog(page,JSON.parse(fs.readFileSync(path.join(data,'capture-card-map.json'),'utf8')));
const capture=JSON.parse(fs.readFileSync(path.join(root,'packages/contracts/src/__fixtures__/build-capture.json'),'utf8')) as BuildCapture;
const sample=snapshotFromCapture(capture,catalog).snapshot;
const fixture=randomUUID().replaceAll('-','');
const role=String(BigInt('0x'+fixture.slice(0,10)));
const uid=`13007${role}`;
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');

describe.skipIf(!url)('Import planning against authoritative PostgreSQL',()=>{
  const pool=new Pool({connectionString:url,max:5}),prisma=new PrismaClient({adapter:new PrismaPg(pool)});
  const repository=new PrismaPlayerStoreRepository(prisma),coordinator=new PrismaPlayerImportCoordinator(prisma);
  const players=new Set<string>(),jobs:string[]=[];
  beforeAll(()=>{if(!/\/[a-z0-9_]+_test(?:\?|$)/.test(url!))throw new Error('Disposable *_test database required');});
  afterAll(async()=>{
    await prisma.queueJob.deleteMany({where:{id:{in:jobs}}});
    await prisma.upload.deleteMany({where:{playerId:{in:[...players]}}});
    await prisma.player.deleteMany({where:{id:{in:[...players]}}});
    await prisma.$disconnect();await pool.end();
  });
  async function seed() {
    const row=await prisma.player.create({data:{roleId:randomUUID(),nickname:'Import planning fixture'}});
    players.add(row.id);return row;
  }
  async function view(id:string) {
    const player=await prisma.player.findUniqueOrThrow({where:{id}});
    const gear=await prisma.gearItem.findMany({where:{playerId:id},orderBy:{fingerprint:'asc'}});
    const gearNames=new Map(gear.map(row=>[row.id,row.fingerprint]));
    const builds=await prisma.build.findMany({where:{playerId:id},orderBy:{capturedAt:'asc'},include:{gear:true}});
    const buildNames=new Map(builds.map(row=>[row.id,row.capturedAt.toISOString()]));
    const scores=await prisma.gearScore.findMany({where:{gear:{playerId:id}},orderBy:[{gearItemId:'asc'},{track:'asc'}]});
    const totals=await prisma.playerScore.findMany({where:{playerId:id},orderBy:{track:'asc'}});
    const {id:ignoredId,createdAt,updatedAt,...fields}=player;
    void ignoredId;void createdAt;void updatedAt;
    return {
      player:fields,
      gear:gear.map(({id:gearId,playerId,uploadId,...fields})=>{void gearId;void playerId;void uploadId;return fields;}),
      scores:scores.map(({gearItemId,updatedAt,...fields})=>{void updatedAt;return {...fields,gear:gearNames.get(gearItemId)};})
        .sort((a,b)=>`${a.gear}:${a.track}`.localeCompare(`${b.gear}:${b.track}`)),
      totals:totals.map(({playerId,buildId,gearIds,updatedAt,...fields})=>{void playerId;void updatedAt;return {...fields,
        build:buildId?buildNames.get(buildId):null,gear:gearIds.map(id=>gearNames.get(id))};}),
      builds:builds.map(row=>({at:row.capturedAt,isCurrent:row.isCurrent,draft:row.draft,combatScore:row.combatScore,
        element:row.element,role:row.role,gear:row.gear.map(ref=>({slot:ref.slot,gear:gearNames.get(ref.gearItemId)})).sort((a,b)=>a.slot.localeCompare(b.slot))})),
      names:await prisma.playerName.findMany({where:{playerId:id},orderBy:{nickname:'asc'},select:{nickname:true,firstSeenAt:true,lastSeenAt:true}}),
      observations:await prisma.playerNameObservation.findMany({where:{playerId:id},orderBy:[{observedAt:'asc'},{nickname:'asc'}],select:{nickname:true,observedAt:true}}),
    };
  }

  it('recovers a duplicate missing card identically through direct and planned PostgreSQL writes',async()=>{
    const fresh={...sample,source:'self' as const,capturedAt:'2026-11-18T00:00:00Z',player:{...sample.player,uid,roleId:role}};
    const upload={kind:'build',fileSha256:sha(fixture+'missing-card'),exporterName:'fixture',exporterVersion:'2.3.1',ipHash:'fixture'};
    for(const planned of [false,true]) {
      const service=new PlayerStoreService(repository,null,planned?coordinator:undefined);
      const initial=await service.store({...fresh,build:undefined},upload);players.add(initial.playerId);
      await service.store({...fresh,source:'inspect',capturedAt:'2026-11-19T00:00:00Z',build:undefined});
      const recovered=await service.store(fresh,upload);
      expect(recovered).toMatchObject({duplicate:true,stale:true});expect(recovered.buildId).toBeTruthy();
      const card=await prisma.build.findUniqueOrThrow({where:{id:recovered.buildId!},include:{upload:true}});
      expect(card.upload?.fileSha256).toBe(upload.fileSha256);expect(card.capturedAt).toEqual(new Date(fresh.capturedAt));
      expect(card.draft).toEqual(fresh.build!.draft);
      const repeated=await service.store(fresh,upload);expect(repeated.buildId).toBe(recovered.buildId);
      expect(await prisma.build.count({where:{playerId:initial.playerId}})).toBe(1);
      await prisma.upload.deleteMany({where:{playerId:initial.playerId}});await prisma.player.delete({where:{id:initial.playerId}});
    }
  },30_000);

  it('matches the legacy writer for fresh, stale, own-backpack, duplicate and profile-only sequences',async()=>{
    const fresh={...sample,source:'self' as const,capturedAt:'2026-11-20T00:00:00Z',player:{...sample.player,uid,roleId:role}};
    const piece=fresh.gear![0]!;
    const better={...piece,instanceId:undefined,stats:piece.stats.map(stat=>({...stat,value:stat.value*2})),
      statsBeforeTitan:piece.statsBeforeTitan?.map(value=>value===null?null:value+1)??null};
    const upload={kind:'build',fileSha256:sha(fixture),exporterName:'fixture',exporterVersion:'1',ipHash:'fixture'};
    const inspectUpload={...upload,kind:'inspect',fileSha256:sha(fixture+'inspect')};
    const sequence=[
      {input:fresh,upload},
      {input:{...fresh,source:'inspect',capturedAt:'2026-11-22T00:00:00Z',build:undefined,player:{...fresh.player,nickname:'New profile'}},upload:inspectUpload},
      {input:{...fresh,capturedAt:'2026-11-21T00:00:00Z',backpack:[better]},upload},
      {input:{...fresh,capturedAt:'2026-11-21T00:00:00Z',backpack:[better]},upload},
      {input:{...fresh,source:'inspect',capturedAt:'2026-11-22T00:00:00Z',build:undefined},upload:inspectUpload},
      {input:{...fresh,capturedAt:'2026-11-23T00:00:00Z',gear:[],build:undefined},profileOnly:true},
    ];
    const baseline:unknown[]=[];
    for(const planned of [false,true]) {
      const service=new PlayerStoreService(repository,catalog,planned?coordinator:undefined);
      let id='';
      for(const [index,step] of sequence.entries()) {
        const result=await service.store(step.input,step.upload,{profileOnly:step.profileOnly});
        id=result.playerId;players.add(id);
        const normalized={result:{...result,playerId:'player',buildId:result.buildId?'build':null},state:await view(id)};
        if(planned)expect(normalized).toEqual(baseline[index]);else baseline.push(normalized);
      }
      await prisma.upload.deleteMany({where:{playerId:id}});
      await prisma.player.delete({where:{id}});
    }
  },60_000);

  it('keeps identical source/backpack decisions without reading or writing legacy rating rows',async()=>{
    const fresh={...sample,source:'self' as const,capturedAt:'2026-11-20T00:00:00Z',player:{...sample.player,uid,roleId:role}};
    const piece=fresh.gear![0]!,better={...piece,instanceId:undefined,stats:piece.stats.map(stat=>({...stat,value:stat.value*2})),
      statsBeforeTitan:piece.statsBeforeTitan?.map(value=>value===null?null:value+1)??null};
    const sequence=[{...fresh,backpack:[better]},
      {...fresh,source:'inspect' as const,capturedAt:'2026-11-22T00:00:00Z',build:undefined,player:{...fresh.player,nickname:'Source-only fixture'}},
      {...fresh,capturedAt:'2026-11-21T00:00:00Z',backpack:[better]}];
    const fingerprint=projectionFingerprint(catalog),baseline:unknown[]=[],queue=new PrismaQueueStore(prisma);
    const id=randomUUID();jobs.push(id);
    await prisma.coreProjectionBudget.update({where:{singleton:true},data:{enabled:true}});
    await queue.insert({id,kind:'players-import',ipHash:id,ip:'192.0.2.202',payload:Buffer.from('source fixture'),recoveryVersion:fixture,projectionFingerprint:fingerprint});
    const job=(await queue.claim(new Date(),{workerId:randomUUID(),handlers:{'players-import':fixture}}))!;
    await queue.setTotal(job.lease!,sequence.length);
    for(const sourceOnly of [false,true]) {
      const service=new PlayerStoreService(repository,catalog,sourceOnly?new PrismaPlayerImportCoordinator(prisma,{catalog,fingerprint}):coordinator);
      let playerId='';
      for(const [index,input] of sequence.entries()) {
        const cacheBefore=sourceOnly?BigInt((await prisma.scoringRevision.findUnique({where:{id:'ranking:players'}}))?.fingerprint??'0'):0n;
        const result=await service.store(input,undefined,sourceOnly?{jobUnit:{lease:job.lease!,key:'source:'+index,inputHash:sha(JSON.stringify(input)),advance:true,projectionFingerprint:fingerprint}}:{});
        playerId=result.playerId;players.add(playerId);
        const {scores,totals,...source}=await view(playerId);void scores;void totals;
        const builds=await prisma.build.findMany({where:{playerId},select:{id:true,capturedAt:true}});
        const captures=new Map(builds.map(row=>[row.id,row.capturedAt.toISOString()]));
        const attribution=(await prisma.playerRatingSource.findUnique({where:{playerId}}))?.buildByTrack as Record<string,string|null>;
        const state={result:{...result,playerId:'player',buildId:result.buildId?'build':null},source,
          attribution:Object.entries(attribution??{}).sort(([a],[b])=>a.localeCompare(b)).map(([track,build])=>[track,build?captures.get(build):null])};
        if(sourceOnly) {
          expect(BigInt((await prisma.scoringRevision.findUniqueOrThrow({where:{id:'ranking:players'}})).fingerprint)).toBeGreaterThan(cacheBefore);
          expect(state).toEqual(baseline[index]);
          expect(await prisma.gearScore.count({where:{gear:{playerId}}})).toBe(0);
          expect(await prisma.playerScore.count({where:{playerId}})).toBe(0);
        } else baseline.push(state);
      }
      if(!sourceOnly)await prisma.player.delete({where:{id:playerId}});
    }
    expect(await prisma.queueProjectionRequirement.count({where:{jobId:id}})).toBe(sequence.length);
    expect(await queue.finish(id,'complete',{stored:sequence.length},null,null,new Date(),job.lease)).toBe('projecting');
  },60_000);

  it('replans after a legacy source mutation, preserving the intervening profile update',async()=>{
    const player=await seed();let calls=0;
    const result=await coordinator.execute({roleId:player.roleId!},undefined,async plan=>{
      calls++;
      const observed=(await plan.findPlayer({roleId:player.roleId!}))!;
      if(calls===1)await prisma.player.update({where:{id:player.id},data:{nickname:'Concurrent newer profile'}});
      await plan.updatePlayer(player.id,{crew:'Planned crew'});return observed.nickname;
    });
    expect(calls).toBe(2);expect(result).toBe('Concurrent newer profile');
    expect(await prisma.player.findUnique({where:{id:player.id}})).toMatchObject({nickname:'Concurrent newer profile',crew:'Planned crew'});
  });

  it('fences changed legacy scores before accepting score-dependent retention',async()=>{
    const player=await seed();
    const piece=await prisma.gearItem.create({data:{playerId:player.id,slot:'helmet',itemId:'fixture',fingerprint:fixture,stars:0,
      enhancement:0,stats:[],augments:[]}});
    await prisma.gearScore.create({data:{gearItemId:piece.id,track:'Frost',slot:'helmet',score:1,maxScore:100}});
    let calls=0;
    const score=await coordinator.execute({roleId:player.roleId!},undefined,async plan=>{
      calls++;
      if(calls===1)await prisma.gearScore.update({where:{gearItemId_track:{gearItemId:piece.id,track:'Frost'}},data:{score:77}});
      const score=(await plan.listGearScores(player.id))[0]!.score;
      if(score<10)await plan.deleteGear([piece.id]);
      return score;
    });
    expect(calls).toBe(2);expect(score).toBe(77);
    expect(await prisma.gearItem.count({where:{id:piece.id}})).toBe(1);
  });

  it('serializes simultaneous plans through the version fence and preserves both updates',async()=>{
    const player=await seed();let arrivals=0,release!:()=>void;
    const bothRead=new Promise<void>(resolve=>{release=resolve;});
    const update=(field:'nickname'|'crew',value:string)=>coordinator.execute({roleId:player.roleId!},undefined,async plan=>{
      if(++arrivals<=2){if(arrivals===2)release();await bothRead;}
      await plan.updatePlayer(player.id,{[field]:value});return value;
    });
    expect(await Promise.all([update('nickname','Parallel name'),update('crew','Parallel crew')]))
      .toEqual(['Parallel name','Parallel crew']);
    expect(arrivals).toBe(3);
    expect(await prisma.player.findUnique({where:{id:player.id}})).toMatchObject({nickname:'Parallel name',crew:'Parallel crew'});
  });

  it('rejects a deleted/recreated player even when its ID and numeric revision match',async()=>{
    const player=await seed();let calls=0;
    const before=await prisma.playerImportVersion.findUniqueOrThrow({where:{playerId:player.id}});
    await coordinator.execute({roleId:player.roleId!},undefined,async plan=>{
      if(++calls===1) {
        await prisma.player.delete({where:{id:player.id}});
        await prisma.player.create({data:{id:player.id,roleId:player.roleId,nickname:'Recreated'}});
        const recreated=await prisma.playerImportVersion.findUniqueOrThrow({where:{playerId:player.id}});
        expect(recreated.sourceRevision).toBe(before.sourceRevision);
        expect(recreated.epoch).not.toBe(before.epoch);
      }
      await plan.updatePlayer(player.id,{crew:'After recreation'});
    });
    expect(calls).toBe(2);
    expect(await prisma.player.findUnique({where:{id:player.id}})).toMatchObject({nickname:'Recreated',crew:'After recreation'});
  });

  it('replans a concurrent identity creation and returns the existing character',async()=>{
    const roleId=randomUUID();let calls=0,created='';
    const result=await coordinator.execute({roleId},undefined,async plan=>{
      calls++;
      if(calls===1){created=(await prisma.player.create({data:{roleId}})).id;players.add(created);}
      return (await plan.findPlayer({roleId})??await plan.createPlayer({roleId,firstSeenAt:new Date(0),lastSeenAt:new Date(0)})).id;
    });
    expect(calls).toBe(2);expect(result).toBe(created);expect(await prisma.player.count({where:{roleId}})).toBe(1);
  });

  it('replays the original unit result after a lost acknowledgement and rejects the stale worker',async()=>{
    const store=new PrismaQueueStore(prisma),id=randomUUID();jobs.push(id);
    await store.insert({id,kind:'players-import',ipHash:id,ip:'192.0.2.200',payload:Buffer.from('fixture'),recoveryVersion:'plan-test'});
    const job=(await store.claim(new Date(),{workerId:randomUUID(),handlers:{'players-import':'plan-test'}}))!;
    const unit={lease:job.lease!,key:'player:1',inputHash:sha(fixture+'unit'),advance:true};
    const service=new PlayerStoreService(repository,null,coordinator),roleId=String(BigInt('0x'+randomUUID().replaceAll('-','').slice(0,12)));
    const input={source:'inspect',capturedAt:'2026-11-27T00:00:00Z',player:{roleId}};
    const first:StoreResult=await service.store(input,undefined,{jobUnit:unit});players.add(first.playerId);
    const version=await prisma.playerImportVersion.findUniqueOrThrow({where:{playerId:first.playerId}});
    expect(await service.store(input,undefined,{jobUnit:unit})).toEqual(first);
    expect(await prisma.playerImportVersion.findUniqueOrThrow({where:{playerId:first.playerId}})).toEqual(version);
    expect((await store.get(id))?.completedUnits).toBe(1);
    await prisma.$executeRaw`UPDATE queue_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=${id}`;
    await store.claim(new Date(),{workerId:randomUUID(),handlers:{'players-import':'plan-test'}});
    await expect(service.store(input,undefined,{jobUnit:unit})).rejects.toBeInstanceOf(JobLeaseLostError);
  });

  it('runs the writer and version triggers with runtime CRUD privileges and no ownership',async()=>{
    const name=`tof_plan_${fixture.slice(0,12)}`;
    const runtimePool=new Pool({connectionString:url,options:`-c role=${name}`,max:2});
    const runtime=new PrismaClient({adapter:new PrismaPg(runtimePool)});
    let created=false;
    try {
      await pool.query(`CREATE ROLE ${name} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);created=true;
      await pool.query(`GRANT USAGE ON SCHEMA public TO ${name}`);
      await pool.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${name}`);
      await pool.query(`GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ${name}`);
      const identity={roleId:String(BigInt('0x'+randomUUID().replaceAll('-','').slice(0,12)))};
      const service=new PlayerStoreService(new PrismaPlayerStoreRepository(runtime),null,new PrismaPlayerImportCoordinator(runtime));
      const first=await service.store({source:'inspect',capturedAt:'2026-11-27T00:00:00Z',player:identity});players.add(first.playerId);
      await service.store({source:'inspect',capturedAt:'2026-11-28T00:00:00Z',player:{...identity,nickname:'Runtime update'}});
      const version=await runtime.playerImportVersion.findUniqueOrThrow({where:{playerId:first.playerId}});
      expect(version.sourceRevision).toBeGreaterThan(1n);
      expect(await runtime.player.findUnique({where:{id:first.playerId}})).toMatchObject({nickname:'Runtime update'});
    } finally {
      await runtime.$disconnect();await runtimePool.end();
      if(created){await pool.query(`DROP OWNED BY ${name}`);await pool.query(`DROP ROLE ${name}`);}
    }
  });
});

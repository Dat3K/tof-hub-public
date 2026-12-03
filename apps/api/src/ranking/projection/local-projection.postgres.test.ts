// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {PrismaPg} from '@prisma/adapter-pg';
import {PrismaClient} from '@prisma/client';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {createPrismaPool} from '../../database/prisma-pool';
import {buildScoringCatalog} from '../../players/scoring-catalog';
import {PlayerStoreService} from '../../players/player-store.service';
import {PrismaPlayerStoreRepository} from '../../players/prisma-player-store.repository';
import {RankingService,parseRankingQuery} from '../ranking.service';
import {ProjectionEngine} from './projection-engine';
import {createRankingReadDatabase} from './ranking-read-database';
import {LocalRankingReadService} from './local-ranking-read.service';
import {RankingCacheService} from '../cache/ranking-cache.service';
import {projectionFingerprint} from './projection-config';

const url=process.env.TOF_HUB_TEST_DATABASE_URL;
describe.skipIf(!url)('local ranking publication on disposable PostgreSQL',()=>{
  const connection=url??'postgresql://localhost/unused_test',pool=createPrismaPool(connection,{max:5});
  const prisma=new PrismaClient({adapter:new PrismaPg(pool)}),read=createRankingReadDatabase(connection);
  const directory=path.resolve(__dirname,'../../../../web/public/game-data');
  const page=JSON.parse(fs.readFileSync(path.join(directory,'build-page.json'),'utf8'));
  const catalog=buildScoringCatalog(page,JSON.parse(fs.readFileSync(path.join(directory,'capture-card-map.json'),'utf8')));
  let playerId:string|undefined;
  beforeAll(async()=>{
    if(!/\/[a-z0-9_]+_test(?:\?|$)/.test(url!))throw new Error('Disposable *_test database required');
    await prisma.coreProjectionBudget.update({where:{singleton:true},data:{enabled:true}});
    // Local generations belong to this isolated test database, not a live node.
    await prisma.$executeRaw`TRUNCATE ranking.control,ranking.generations CASCADE`;
    await prisma.$executeRaw`INSERT INTO ranking.control(singleton) VALUES(true)`;
  });
  afterAll(async()=>{
    if(playerId)await prisma.player.deleteMany({where:{id:playerId}});
    await read.close();await prisma.$disconnect();await pool.end();
  });
  it('rebuilds the existing API, atomically replaces generations, then applies deletion while acknowledgements are offline',async()=>{
    const gear=page.demoDraft.gear.map((item:{id:string;stars:number;enhancement:number;titan:boolean;augmented?:boolean;rareId:string;rareLevel:number;
      rows:{type:string;value:number;beforeTitan:number|null}[];augments:{type:string;value:number}[]})=>({slot:item.id,itemId:item.id+'_demo',stars:item.stars,
      enhancement:item.enhancement,titan:item.titan,augmented:!!item.augmented,rareId:item.rareId||null,rareLevel:item.rareLevel,
      stats:item.rows.map(row=>({type:row.type,value:row.value})),statsBeforeTitan:item.rows.map(row=>row.beforeTitan),augments:item.augments}));
    const identity=BigInt('0x'+randomUUID().replaceAll('-','').slice(0,16)).toString(),service=new PlayerStoreService(new PrismaPlayerStoreRepository(prisma),catalog);
    const result=await service.store({source:'self',capturedAt:'2026-11-20T10:00:00.000Z',player:{roleId:identity,uid:'1300242918',nickname:'Projection fixture'},gear,
      build:{draft:{note:'fixture'},combatScore:100,element:'Frost',role:'dps'}});
    playerId=(await prisma.player.findUniqueOrThrow({where:{roleId:identity}})).id;
    const localRead=new LocalRankingReadService(read),cache=new RankingCacheService(prisma,localRead);
    const legacy=new RankingService(prisma),local=new RankingService(prisma,null,null,null,localRead);
    await expect(local.players(parseRankingQuery({track:'all'}))).rejects.toThrow('being prepared');
    const firstFingerprint=projectionFingerprint(catalog);
    const first=new ProjectionEngine(prisma,prisma,'primary',catalog,firstFingerprint);
    for(let n=0;n<10;n++)if((await first.tick({events:20,scan:20})).activated)break;
    const active=await prisma.$queryRaw<{id:string}[]>`SELECT active_generation AS id FROM ranking.control`;
    expect(active[0].id).toBeTruthy();
    await first.heartbeat('running');
    expect((await localRead.status()).state).toBe('current');
    const firstRevision=await cache.getRevision();
    expect(firstRevision).toMatch(/^local:/);
    for(const track of ['all','Frost-Volt']) {
      const query=parseRankingQuery({track,q:'Projection fixture'});
      expect(await local.gear(query)).toEqual(await legacy.gear(query));
      expect(await local.players(query)).toEqual(await legacy.players(query));
    }
    // Native gear reads preserve the existing filters, display order, original
    // GRV places and page counts while hydrating only the selected equipment.
    for(const raw of [{track:'all'},{track:'all',verified:'1'},{track:'all',sort:'grv-asc'},
      {track:'all',sort:'aug'},{track:'all',sort:'name-desc'},{track:'all',sort:'updated'},{track:'all',sort:'updated-asc'},{track:'all',q:'Projection fixture'},
      {track:'all',q:'No matching fixture',slots:'helmet'},{track:'all',offset:'1',limit:'2'}]) {
      const query=parseRankingQuery(raw);
      expect(await local.gear(query)).toEqual(await legacy.gear(query));
    }
    const rankQuery=parseRankingQuery({track:'all'});
    for(const sort of ['updated','updated-asc']) {
      const query=parseRankingQuery({track:'all',sort});
      expect(await local.players(query)).toEqual(await legacy.players(query));
    }
    const pieceIds=(await local.gear(rankQuery)).entries.map(entry=>entry.gear.id);
    expect(await local.gearRanks(rankQuery,pieceIds)).toEqual(await legacy.gearRanks(rankQuery,pieceIds));
    expect(await local.gearRanks(rankQuery,['a'.repeat(36)])).toEqual(await legacy.gearRanks(rankQuery,['a'.repeat(36)]));
    expect(await local.boardRank('gear',rankQuery,20)).toEqual(await legacy.boardRank('gear',rankQuery,20));
    expect((await local.players(parseRankingQuery({track:'Frost'}))).entries.find(row=>row.buildId===result.buildId)).toBeTruthy();
    await expect(read.prisma.player.update({where:{id:playerId},data:{nickname:'Must fail'}})).rejects.toThrow();
    await first.flushAcknowledgements();
    const offline={$transaction:async()=>{throw new Error('Offline primary fixture');}} as unknown as PrismaClient;
    const second=new ProjectionEngine(prisma,offline,'primary',catalog,'fixture-b');
    await second.tick({events:20,scan:20});
    expect((await localRead.status()).state).toBe('building');
    expect((await prisma.$queryRaw<{id:string}[]>`SELECT active_generation AS id FROM ranking.control`)[0].id).toBe(active[0].id);
    await localRead.snapshot(async tx=>{
      const before=await tx.$queryRaw<{generation:string}[]>`SELECT generation FROM ranking_read.cache_revision`;
      for(let n=0;n<10;n++)if((await second.tick({events:20,scan:20})).activated)break;
      const after=await tx.$queryRaw<{generation:string}[]>`SELECT generation FROM ranking_read.cache_revision`;
      expect(after).toEqual(before); // An in-flight request remains on its original generation.
      expect(before[0].generation).toBe(active[0].id);
    });
    expect((await prisma.$queryRaw<{id:string}[]>`SELECT active_generation AS id FROM ranking.control`)[0].id).not.toBe(active[0].id);
    expect(await cache.getRevision()).not.toBe(firstRevision);
    await expect(second.flushAcknowledgements()).rejects.toThrow('Offline primary fixture');
    // A frozen projection immediately respects the current moderation gate.
    const beforeHidden=await cache.getRevision();
    await prisma.player.update({where:{id:playerId},data:{hidden:true}});
    expect(await cache.getRevision()).not.toBe(beforeHidden);
    expect((await local.players(parseRankingQuery({track:'all',q:'Projection fixture'}))).entries).toEqual([]);
    await prisma.player.delete({where:{id:playerId}});
    for(let n=0;n<5;n++)await second.tick({events:20,scan:20});
    expect((await prisma.$queryRaw<{deleted:boolean}[]>`SELECT deleted FROM ranking.player_versions WHERE player_id=${playerId}::uuid
      AND generation=(SELECT active_generation FROM ranking.control)`)[0].deleted).toBe(true);
    expect((await local.gear(parseRankingQuery({track:'all',q:'Projection fixture'}))).entries).toEqual([]);
    // One source event can have receipts in both generations. Retiring its old
    // receipt must preserve the active generation's still-unacknowledged one.
    const pendingActive=()=>prisma.$queryRaw<{event_id:string}[]>`SELECT event_id FROM ranking.applied_events
      WHERE generation=(SELECT active_generation FROM ranking.control) AND NOT acknowledged ORDER BY event_id`;
    const pendingBeforeCleanup=await pendingActive();
    expect(pendingBeforeCleanup.length).toBeGreaterThan(0);
    for(let n=0;n<10;n++)await second.cleanupRetired(20);
    expect(await pendingActive()).toEqual(pendingBeforeCleanup);
    expect(await prisma.$queryRaw`SELECT id FROM ranking.generations WHERE state='retired'`).toEqual([]);
  },60_000);
});

import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {Pool} from 'pg';
import {PrismaPg} from '@prisma/adapter-pg';
import {PrismaClient} from '@prisma/client';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import capture from '../../../../packages/contracts/src/__fixtures__/build-capture.json';
import {SavedBuildRankingService} from '../build/saved-build-ranking.service';
import {RankingService} from '../ranking/ranking.service';
import {RankingCacheService} from '../ranking/cache/ranking-cache.service';
import {PrismaPlayerStoreRepository} from './prisma-player-store.repository';

const url=process.env.TOF_HUB_TEST_DATABASE_URL;
describe.skipIf(!url)('saved ranking invalidation on isolated Postgres schema',()=>{
  const schema='ranking_revision_test_'+randomUUID().replaceAll('-','');
  const admin=new Pool({connectionString:url});
  const pool=new Pool({connectionString:url,options:`-c search_path=${schema}`});
  const prisma=new PrismaClient({adapter:new PrismaPg(pool,{schema})});
  const repository=new PrismaPlayerStoreRepository(prisma);
  const cache=new RankingCacheService(prisma);
  const migration=(name:string)=>readFileSync(resolve(__dirname,'../../prisma/migrations',name,'migration.sql'),'utf8');
  beforeAll(async()=>{
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(migration('20261011180000_scoring_revision'));
    await pool.query(`INSERT INTO scoring_revisions VALUES ('ranking:players','0',NOW())`);
    await pool.query(`CREATE TABLE players(id text PRIMARY KEY,uid text UNIQUE,region text,hidden boolean NOT NULL DEFAULT false);
      CREATE TABLE player_scores(player_id text REFERENCES players(id) ON DELETE CASCADE,track text,region text,build_id text,
        score double precision,max_score double precision,source_track text,gear_ids text[] DEFAULT ARRAY[]::text[],updated_at timestamp(3),
        PRIMARY KEY(player_id,track));
      INSERT INTO players(id,uid,region) VALUES ('owner','1301564092','EU'),('rival','1301564093','EU');`);
    await pool.query(migration('20261127000000_player_ranking_invalidation'));
  });
  afterAll(async()=>{
    vi.useRealTimers();
    await prisma.$disconnect();await pool.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.end();
  });

  it('invalidates saved places after score replacement, empty scores, SQL visibility changes and cascading player deletion',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    const profiles={get:async()=>({capture,source:{digest:'saved'}})};
    const service=new SavedBuildRankingService(profiles as never,new RankingService(prisma),cache,prisma);
    const get=()=>service.get('1301564092','dps-frost',{role:'dps',element:'Frost'});
    const scores=[{track:'Frost-Volt',score:1000000,maxScore:100,gearIds:['rival-gear']}];
    const replace=(rows:typeof scores)=>repository.transaction(store=>store.savePlayerScores('rival','EU',null,rows));
    await replace(scores);
    await expect(get()).resolves.toMatchObject({available:true,global:2,region:{code:'EU',rank:2}});
    await replace([]);
    // Keep the promised minute of coalescing, even after the durable revision changes.
    await expect(get()).resolves.toMatchObject({global:2});
    vi.advanceTimersByTime(60001);
    await expect(get()).resolves.toMatchObject({global:1});
    await replace(scores);
    vi.advanceTimersByTime(60001);
    await expect(get()).resolves.toMatchObject({global:2});
    await pool.query(`UPDATE players SET hidden=true WHERE id='rival'`);
    vi.advanceTimersByTime(60001);
    await expect(get()).resolves.toMatchObject({global:1});
    await pool.query(`UPDATE players SET hidden=false WHERE id='rival'`);
    vi.advanceTimersByTime(60001);
    await expect(get()).resolves.toMatchObject({global:2});
    await pool.query(`DELETE FROM players WHERE id='rival'`);
    vi.advanceTimersByTime(60001);
    await expect(get()).resolves.toMatchObject({global:1});
    expect(await prisma.playerScore.count()).toBe(0);
    const revision=await cache.getRevision();
    await pool.query(`UPDATE players SET hidden=false WHERE id='owner'`);
    await pool.query(`DELETE FROM players WHERE id='missing'`);
    expect(await cache.getRevision()).toBe(revision);
  });

  it('rolls back scores and visibility when their revision cannot be published',async()=>{
    const revision=await cache.getRevision();
    await pool.query(`UPDATE scoring_revisions SET fingerprint='invalid' WHERE id='ranking:players'`);
    try {
      await expect(repository.transaction(store=>store.savePlayerScores('owner','EU',null,
        [{track:'Frost-Volt',score:80,maxScore:100,gearIds:['owner-gear']}]))).rejects.toThrow();
      expect(await prisma.playerScore.count({where:{playerId:'owner'}})).toBe(0);
      await expect(pool.query(`UPDATE players SET hidden=true WHERE id='owner'`)).rejects.toThrow();
      expect((await pool.query(`SELECT hidden FROM players WHERE id='owner'`)).rows[0].hidden).toBe(false);
    } finally {
      await pool.query(`UPDATE scoring_revisions SET fingerprint=$1 WHERE id='ranking:players'`,[revision]);
    }
  });
});

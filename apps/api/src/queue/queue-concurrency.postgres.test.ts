// @vitest-environment node
import {randomUUID} from 'node:crypto';
import {PrismaPg} from '@prisma/adapter-pg';
import {PrismaClient} from '@prisma/client';
import {describe,expect,it} from 'vitest';
import {createPrismaPool} from '../database/prisma-pool';
import {PrismaQueueStore,type JobKind} from './job-queue.store';

const url=process.env.TOF_HUB_TEST_DATABASE_URL;
describe.skipIf(!url)('Queue concurrency on isolated PostgreSQL',()=>{
  it('enforces the cluster cap and one job per kind across independent worker stores',async()=>{
    if(!/\/[a-z0-9_]+_test(?:\?|$)/.test(url!))throw new Error('Disposable *_test database required');
    const pool=createPrismaPool(url!,{max:4}),db=new PrismaClient({adapter:new PrismaPg(pool)});
    const first=new PrismaQueueStore(db),second=new PrismaQueueStore(db),ids:string[]=[];
    const [previous]=await db.$queryRaw<{max:number}[]>`SELECT max_running AS max FROM queue_runtime_policy WHERE singleton`;
    try {
      expect(await first.active()).toEqual([]);
      await db.$executeRaw`UPDATE queue_runtime_policy SET max_running=2 WHERE singleton`;
      for(const kind of ['players-import','players-import','build-import','wish-import'] as JobKind[]) {
        const id=randomUUID();ids.push(id);
        await first.insert({id,kind,ipHash:id,ip:'192.0.2.91',payload:Buffer.from('isolated concurrency fixture')});
      }
      const options={workerId:randomUUID(),handlers:{'players-import':null,'build-import':null,'wish-import':null}};
      const bulk=await first.claim(new Date(),options),build=await second.claim(new Date(),{...options,workerId:randomUUID()});
      expect(bulk?.id).toBe(ids[0]);expect(build?.id).toBe(ids[2]);
      expect(await first.claim(new Date(),options)).toBeNull();
      await first.finish(bulk!.id,'complete',{},null,null,new Date(),bulk!.lease);
      const next=await first.claim(new Date(),options);expect(next?.id).toBe(ids[1]);
      expect(await second.claim(new Date(),options)).toBeNull();
    } finally {
      // Only records created by this fixture; no source writes were performed.
      await db.queueJob.updateMany({where:{id:{in:ids}},data:{state:'failed',finishedAt:new Date(),payload:null,workerId:null,leaseUntil:null}});
      await db.queueJob.deleteMany({where:{id:{in:ids}}});
      await db.$executeRaw`UPDATE queue_runtime_policy SET max_running=${previous.max} WHERE singleton`;
      await db.$disconnect();await pool.end();
    }
  });
});

// @vitest-environment node
import {randomUUID} from 'node:crypto';
import {PrismaClient} from '@prisma/client';
import {PrismaPg} from '@prisma/adapter-pg';
import {describe,expect,it} from 'vitest';
import {createPrismaPool} from '../database/prisma-pool';
import {PrismaQueueStore} from './job-queue.store';

const url=process.env.TOF_HUB_TEST_DATABASE_URL;
describe.skipIf(!url)('queue worker preference on disposable PostgreSQL',()=>{
  it('fences new claims and preference in Core without stealing an in-flight lease',async()=>{
    if(!/\/[a-z0-9_]+_test(?:\?|$)/.test(url!))throw new Error('Disposable *_test database required');
    const pool=createPrismaPool(url!,{max:2}),db=new PrismaClient({adapter:new PrismaPg(pool)}),store=new PrismaQueueStore(db);
    const suffix=randomUUID().replaceAll('-',''),preferred='preferred_'+suffix,reserve='reserve_'+suffix,workerId=randomUUID(),jobs:string[]=[];
    const options={workerId,nodeId:preferred,preferredNode:preferred,handlers:{'players-import':suffix}};
    const enqueue=async()=>{const id=randomUUID();jobs.push(id);await store.insert({id,kind:'players-import',ipHash:id,ip:'192.0.2.90',payload:Buffer.from('fixture'),recoveryVersion:suffix});return id;};
    try {
      const first=await enqueue(),second=await enqueue();
      const active=await store.claim(new Date(),options);expect(active?.id).toBe(first);
      await store.workerPresence({nodeId:preferred,workerId,handlers:{'players-import':suffix},ready:true});
      await db.$executeRaw`INSERT INTO queue_worker_controls(node_id,claims_enabled,reason_code) VALUES(${preferred},false,'DEGRADED')`;
      expect(await store.claim(new Date(),{...options,workerId:randomUUID(),nodeId:reserve})).toBeNull();
      await store.finish(first,'complete',{},null,null,new Date(),active!.lease);
      expect(await store.claim(new Date(),options)).toBeNull();
      const fallback=await store.claim(new Date(),{...options,workerId:randomUUID(),nodeId:reserve});expect(fallback?.id).toBe(second);
      await store.finish(second,'complete',{},null,null,new Date(),fallback!.lease);
      const third=await enqueue();
      await db.$executeRaw`UPDATE queue_worker_controls SET claims_enabled=true,claims_until=clock_timestamp()-interval '1 second' WHERE node_id=${preferred}`;
      expect(await store.claim(new Date(),options)).toBeNull();
      await db.$executeRaw`UPDATE queue_worker_controls SET claims_until=clock_timestamp()+interval '20 seconds' WHERE node_id=${preferred}`;
      const resumed=await store.claim(new Date(),options);expect(resumed?.id).toBe(third);
      await store.finish(third,'complete',{},null,null,new Date(),resumed!.lease);
    } finally {
      await db.queueJob.deleteMany({where:{id:{in:jobs}}});
      await db.$executeRaw`DELETE FROM queue_worker_controls WHERE node_id=${preferred}`;
      await db.queueWorkerPresence.deleteMany({where:{nodeId:preferred}});
      await db.$disconnect();await pool.end();
    }
  });
  it('prefers a compatible ready worker and falls back after expiry without stealing its live job',async()=>{
    if(!/\/[a-z0-9_]+_test(?:\?|$)/.test(url!))throw new Error('Disposable *_test database required');
    const pool=createPrismaPool(url!,{max:2}),db=new PrismaClient({adapter:new PrismaPg(pool)}),store=new PrismaQueueStore(db);
    const suffix=randomUUID().replaceAll('-',''),preferred='preferred_'+suffix,reserve='reserve_'+suffix,workerId=randomUUID(),jobs:string[]=[];
    const claim={workerId:randomUUID(),nodeId:reserve,preferredNode:preferred,handlers:{'players-import':suffix}};
    const enqueue=async()=>{const id=randomUUID();jobs.push(id);await store.insert({id,kind:'players-import',ipHash:id,ip:'192.0.2.90',payload:Buffer.from('fixture'),recoveryVersion:suffix});return id;};
    try {
      const id=await enqueue();
      await store.workerPresence({nodeId:preferred,workerId,handlers:{'players-import':suffix},ready:true});
      expect(await store.claim(new Date(),claim)).toBeNull();
      const own=await store.claim(new Date(),{...claim,workerId,nodeId:preferred});expect(own?.id).toBe(id);
      await db.queueWorkerPresence.update({where:{nodeId:preferred},data:{readyUntil:new Date(Date.now()-1000)}});
      await enqueue();expect(await store.claim(new Date(),claim)).toBeNull(); // live job lease still owns the serial slot
      await store.finish(id,'complete',{},null,null,new Date(),own!.lease);
      const fallback=await store.claim(new Date(),claim);expect(fallback).not.toBeNull();
      await store.finish(fallback!.id,'complete',{},null,null,new Date(),fallback!.lease);
      const repaired=await enqueue();
      await store.workerPresence({nodeId:preferred,workerId,handlers:{'players-import':'incompatible'},ready:true});
      const compatible=await store.claim(new Date(),claim);expect(compatible?.id).toBe(repaired);
      await store.finish(repaired,'complete',{},null,null,new Date(),compatible!.lease);
    } finally {
      await db.queueJob.deleteMany({where:{id:{in:jobs}}});await db.queueWorkerPresence.deleteMany({where:{nodeId:preferred}});
      await db.$disconnect();await pool.end();
    }
  });
});

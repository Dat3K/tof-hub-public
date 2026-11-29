import {createHash,randomUUID} from 'node:crypto';
import {describe,expect,it,vi} from 'vitest';
import {BadRequestException} from '@nestjs/common';
import {JOB_LEASE_MS,JobLeaseLostError} from '../database/job-unit';
import {JobQueueService,hashIp} from './job-queue.service';
import {MemoryQueueStore,QUEUE_ATTEMPTS_WITHOUT_PROGRESS} from './job-queue.store';

const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const job=()=>({id:randomUUID(),kind:'players-import' as const,ipHash:hashIp('192.0.2.220'),ip:'192.0.2.220',
  requestKey:randomUUID(),requestHash:hash('fixture'),payload:Buffer.from('fixture'),recoveryVersion:'fixture-v1'});

describe('Recovery operator controls',()=>{
  it('quarantines repeated no-progress failures with a retained file and reports the paused state',async()=>{
    vi.useFakeTimers();
    const store=new MemoryQueueStore(),notifications={queued:vi.fn(),importInterrupted:vi.fn()},queue=new JobQueueService(store,undefined,notifications as never);
    const handler=vi.fn(async()=>{throw new Error('Private handler detail');});
    queue.register('players-import',handler,{recoveryVersion:'fixture-v1'});
    try {
      const accepted=await queue.enqueue('players-import',Buffer.from('fixture'),'192.0.2.220');
      for(let i=0;i<QUEUE_ATTEMPTS_WITHOUT_PROGRESS;i++) {
        await vi.advanceTimersByTimeAsync(1);
        if(i+1<QUEUE_ATTEMPTS_WITHOUT_PROGRESS){await vi.advanceTimersByTimeAsync(301_000);queue.kick();}
      }
      expect(handler).toHaveBeenCalledTimes(QUEUE_ATTEMPTS_WITHOUT_PROGRESS);
      expect(await store.active()).toEqual([]);
      expect(await store.get(accepted.id)).toMatchObject({state:'failed',quarantinedAt:expect.any(Date),completedUnits:0});
      expect((await store.recoveryStatus())[0].bytes).toBe(7);
      expect(notifications.importInterrupted.mock.lastCall?.[0]).toMatchObject({quarantinedAt:expect.any(Date)});
      await store.prune(0);
      expect(await store.get(accepted.id)).not.toBeNull();
    } finally {queue.onModuleDestroy();vi.useRealTimers();}
  });

  it('stops a process-crash loop before executing a ninth attempt',async()=>{
    vi.useFakeTimers();
    const store=new MemoryQueueStore(),metadata=job();
    await store.insert(metadata);
    for(let i=0;i<QUEUE_ATTEMPTS_WITHOUT_PROGRESS;i++) {
      expect(await store.claim(new Date(),{workerId:randomUUID(),handlers:{'players-import':'fixture-v1'}})).not.toBeNull();
      await vi.advanceTimersByTimeAsync(JOB_LEASE_MS+1);
    }
    const queue=new JobQueueService(store),handler=vi.fn();queue.register('players-import',handler,{recoveryVersion:'fixture-v1'});
    try {
      queue.kick();await vi.advanceTimersByTimeAsync(1);
      expect(handler).not.toHaveBeenCalled();
      expect(await store.get(metadata.id)).toMatchObject({state:'failed',lastErrorCode:'AttemptsExhausted',quarantinedAt:expect.any(Date)});
    } finally {queue.onModuleDestroy();vi.useRealTimers();}
  });

  it('does not exhaust the failure budget while each attempt makes new durable progress',async()=>{
    vi.useFakeTimers();
    const store=new MemoryQueueStore(),queue=new JobQueueService(store);let attempts=0;
    queue.register('players-import',async(_payload,{execution})=>{
      attempts++;
      if(attempts===11)return {stored:10};
      await execution!.record(execution!.unit(`profile:${attempts}`,hash(String(attempts)),true),{stored:1});
      throw new Error('Interrupted after progress');
    },{recoveryVersion:'fixture-v1'});
    try {
      const accepted=await queue.enqueue('players-import',Buffer.from('fixture'),'192.0.2.220');
      for(let i=0;i<11;i++){await vi.advanceTimersByTimeAsync(1);if(i<10){await vi.advanceTimersByTimeAsync(301_000);queue.kick();}}
      expect(await store.get(accepted.id)).toMatchObject({state:'complete',completedUnits:10,result:{stored:10}});
      expect(attempts).toBe(11);
    } finally {queue.onModuleDestroy();vi.useRealTimers();}
  });

  it('fences the old owner, requires compatibility for resume, and follows an explicit revalidation privately',async()=>{
    const store=new MemoryQueueStore(),metadata=job();await store.insert(metadata);
    const claimed=(await store.claim(new Date(),{workerId:'old',handlers:{'players-import':'fixture-v1'}}))!;
    await store.recordUnit({lease:claimed.lease!,key:'profile:1',inputHash:hash('1'),advance:true},{saved:1});
    await store.quarantine(metadata.id,'OperatorQuarantine');
    expect(await store.heartbeat(claimed.lease!)).toBe(false);
    await expect(store.recordUnit({lease:claimed.lease!,key:'profile:2',inputHash:hash('2')},{})).rejects.toBeInstanceOf(JobLeaseLostError);
    await expect(store.resume(metadata.id,'fixture-v2')).rejects.toMatchObject({status:409});
    const next=await store.replay(metadata.id,'fixture-v2');
    expect((await store.findRequest(metadata.ipHash,metadata.kind,metadata.requestKey,metadata.requestHash))?.id).toBe(next.id);
    expect((await store.get(metadata.id))?.replacementJobId).toBe(next.id);
    const queue=new JobQueueService(store);
    try {
      expect((await queue.get(metadata.id,metadata.ip))?.id).toBe(next.id);
      expect(await queue.get(metadata.id,'192.0.2.221')).toBeNull();
      const current=(await store.claim(new Date(),{workerId:'new',handlers:{'players-import':'fixture-v2'}}))!;
      expect(current.payload).toEqual(metadata.payload);expect(current.completedUnits).toBe(0);
      await store.finish(next.id,'complete',{stored:1},null,null,new Date(),current.lease);
      expect(await queue.get(metadata.id,metadata.ip)).toMatchObject({id:next.id,state:'complete',result:{stored:1}});
    } finally {queue.onModuleDestroy();}
  });

  it('retains an explicit revalidation when the repaired parser rejects it before new receipts',async()=>{
    const store=new MemoryQueueStore(),metadata=job();await store.insert(metadata);
    await store.quarantine(metadata.id,'OperatorQuarantine');
    const next=await store.replay(metadata.id,'fixture-v2');
    const queue=new JobQueueService(store);queue.register('players-import',async()=>{throw new BadRequestException('New validation refuses this file');},{recoveryVersion:'fixture-v2'});
    try {
      queue.kick();await queue.idle();
      expect(await store.get(next.id)).toMatchObject({state:'failed',attempts:1,quarantinedAt:expect.any(Date)});
      expect((await store.recoveryStatus())[0].bytes).toBe(metadata.payload.length);
      expect((await queue.get(metadata.id,metadata.ip))?.id).toBe(next.id);
    } finally {queue.onModuleDestroy();}
  });
});

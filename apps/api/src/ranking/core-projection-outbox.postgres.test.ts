// @vitest-environment node
import {randomUUID} from 'node:crypto';
import {createPrismaPool} from '../database/prisma-pool';
import {PrismaPg} from '@prisma/adapter-pg';
import {Prisma,PrismaClient} from '@prisma/client';
import {CoreProjectionOutbox} from './projection/core-projection-outbox';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

const url=process.env.TOF_HUB_TEST_DATABASE_URL;
describe.skipIf(!url)('Core projection outbox on disposable PostgreSQL',()=>{
  const pool=createPrismaPool(url??'postgresql://localhost/unused_test',{max:5}),prisma=new PrismaClient({adapter:new PrismaPg(pool)});
  const players:string[]=[];
  beforeAll(async()=>{
    if(!/\/[a-z0-9_]+_test(?:\?|$)/.test(url!))throw new Error('Disposable *_test database required');
    await prisma.coreProjectionBudget.update({where:{singleton:true},data:{enabled:true}});
  });
  afterAll(async()=>{
    await prisma.player.deleteMany({where:{id:{in:players}}});
    await prisma.$disconnect();await pool.end();
  });
  const create=async()=>{
    const player=await prisma.player.create({data:{roleId:randomUUID()}});players.push(player.id);return player;
  };

  it('coalesces one immutable source event per player transaction at the final revision',async()=>{
    const id=await prisma.$transaction(async tx=>{
      await tx.$queryRaw`SELECT set_config('tof.import_scoring','fixture-fingerprint',true)`;
      const player=await tx.player.create({data:{roleId:randomUUID()}});players.push(player.id);
      await tx.player.update({where:{id:player.id},data:{nickname:'First'}});
      await tx.player.update({where:{id:player.id},data:{nickname:'Final'}});
      return player.id;
    });
    const version=await prisma.playerImportVersion.findUniqueOrThrow({where:{playerId:id}});
    const events=await prisma.coreProjectionEvent.findMany({where:{playerId:id}});
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({kind:'changed',sourceEpoch:version.epoch,sourceRevision:version.sourceRevision,
      scoringFingerprint:'fixture-fingerprint'});
    await expect(prisma.coreProjectionEvent.update({where:{id:events[0].id},data:{scoringFingerprint:'modified'}}))
      .rejects.toThrow('immutable');
  });

  it('rolls back source, revision and event together',async()=>{
    const id=randomUUID();
    await expect(prisma.$transaction(async tx=>{
      await tx.player.create({data:{id}});throw new Error('Rollback fixture');
    })).rejects.toThrow('Rollback fixture');
    expect(await prisma.player.findUnique({where:{id}})).toBeNull();
    expect(await prisma.playerImportVersion.findUnique({where:{playerId:id}})).toBeNull();
    expect(await prisma.coreProjectionEvent.count({where:{playerId:id}})).toBe(0);
  });

  it('publishes a former-name change even when no current profile field changed',async()=>{
    const player=await create();
    const before=await prisma.playerImportVersion.findUniqueOrThrow({where:{playerId:player.id}});
    await prisma.playerName.create({data:{playerId:player.id,nickname:'Historical fixture name'}});
    const current=await prisma.playerImportVersion.findUniqueOrThrow({where:{playerId:player.id}});
    expect(current.sourceRevision).toBeGreaterThan(before.sourceRevision);
    const event=await prisma.coreProjectionEvent.findFirstOrThrow({where:{playerId:player.id},orderBy:{sequence:'desc'}});
    expect(event).toMatchObject({kind:'changed',sourceEpoch:current.epoch,sourceRevision:current.sourceRevision});
  });

  it('keeps a deletion tombstone after source and its planning fence disappear',async()=>{
    const player=await create(),before=await prisma.playerImportVersion.findUniqueOrThrow({where:{playerId:player.id}});
    await prisma.player.delete({where:{id:player.id}});
    expect(await prisma.playerImportVersion.findUnique({where:{playerId:player.id}})).toBeNull();
    const events=await prisma.coreProjectionEvent.findMany({where:{playerId:player.id},orderBy:{sequence:'asc'}});
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({kind:'deleted',sourceEpoch:before.epoch,sourceRevision:before.sourceRevision+1n});
  });

  it('coalesces delete/recreate within one transaction to the final new epoch',async()=>{
    const player=await create(),before=await prisma.playerImportVersion.findUniqueOrThrow({where:{playerId:player.id}});
    await prisma.$transaction(async tx=>{
      await tx.player.delete({where:{id:player.id}});
      await tx.player.create({data:{id:player.id,roleId:player.roleId}});
    });
    const current=await prisma.playerImportVersion.findUniqueOrThrow({where:{playerId:player.id}});
    const events=await prisma.coreProjectionEvent.findMany({where:{playerId:player.id},orderBy:{sequence:'asc'}});
    expect(events).toHaveLength(2);
    expect(current.epoch).not.toBe(before.epoch);
    expect(events[1]).toMatchObject({kind:'changed',sourceEpoch:current.epoch,sourceRevision:current.sourceRevision});
  });

  it('finds an earlier late commit even after a later sequence has been acknowledged',async()=>{
    const first=randomUUID();players.push(first);
    const connection=await pool.connect();
    try {
      await connection.query('BEGIN');
      await connection.query('INSERT INTO players(id,updated_at) VALUES($1,CURRENT_TIMESTAMP)',[first]);
      const second=await create();
      const later=await prisma.coreProjectionEvent.findFirstOrThrow({where:{playerId:second.id}});
      expect(await prisma.coreProjectionEvent.count({where:{playerId:first}})).toBe(0);
      await prisma.coreProjectionReceipt.create({data:{consumerId:'primary',eventId:later.id,generationId:randomUUID(),outcome:'applied'}});
      await connection.query('COMMIT');
      const earlier=await prisma.coreProjectionEvent.findFirstOrThrow({where:{playerId:first}});
      expect(earlier.sequence).toBeLessThan(later.sequence);
      const pending=await prisma.coreProjectionEvent.findMany({where:{playerId:{in:[first,second.id]},receipts:{none:{consumerId:'primary'}}}});
      expect(pending.map(event=>event.id)).toEqual([earlier.id]);
    } finally {await connection.query('ROLLBACK');connection.release();}
  });

  it('requires every required consumer receipt and the retention interval before deleting',async()=>{
    // Old age is supplied only to this synthetic event, never by the source trigger.
    const player=await create();
    const event=await prisma.coreProjectionEvent.create({data:{playerId:player.id,sourceEpoch:randomUUID(),sourceRevision:0n,
      kind:'changed',createdAt:new Date(Date.now()-3_600_000)}});
    await expect(prisma.coreProjectionEvent.delete({where:{id:event.id}})).rejects.toThrow('retention');
    await prisma.coreProjectionReceipt.create({data:{consumerId:'primary',eventId:event.id,generationId:randomUUID(),outcome:'applied'}});
    await expect(prisma.coreProjectionEvent.delete({where:{id:event.id}})).rejects.toThrow('retention');
    await prisma.coreProjectionReceipt.create({data:{consumerId:'worker',eventId:event.id,generationId:randomUUID(),outcome:'superseded'}});
    await prisma.coreProjectionEvent.delete({where:{id:event.id}});
    expect(await prisma.coreProjectionReceipt.count({where:{eventId:event.id}})).toBe(0);
    const recent=await prisma.coreProjectionEvent.create({data:{playerId:player.id,sourceEpoch:randomUUID(),sourceRevision:0n,kind:'changed'}});
    await prisma.coreProjectionReceipt.createMany({data:['primary','worker'].map(consumerId=>({consumerId,eventId:recent.id,generationId:randomUUID(),outcome:'applied'}))});
    await expect(prisma.coreProjectionEvent.delete({where:{id:recent.id}})).rejects.toThrow('retention');
  });

  it('cleans acknowledged old events using the restricted receipt role without event UPDATE',async()=>{
    const role=Prisma.raw('"cleanup_'+randomUUID().replaceAll('-','')+'"');
    await prisma.$executeRaw(Prisma.sql`CREATE ROLE ${role}`);
    try {
      await prisma.$executeRaw(Prisma.sql`GRANT USAGE ON SCHEMA public TO ${role}`);
      await prisma.$executeRaw(Prisma.sql`GRANT SELECT,DELETE ON core_projection_events TO ${role}`);
      await prisma.$executeRaw(Prisma.sql`GRANT SELECT ON projection_consumers,core_projection_receipts,core_projection_budget,queue_projection_requirements TO ${role}`);
      await prisma.$executeRaw(Prisma.sql`GRANT UPDATE(retained_events) ON core_projection_budget TO ${role}`);
      const player=await create();
      const event=await prisma.coreProjectionEvent.create({data:{playerId:player.id,sourceEpoch:randomUUID(),sourceRevision:0n,
        kind:'changed',createdAt:new Date(Date.now()-3_600_000)}});
      const cleanup=()=>prisma.$transaction(async tx=>{
        await tx.$executeRaw(Prisma.sql`SET LOCAL ROLE ${role}`);
        return new CoreProjectionOutbox(tx as unknown as PrismaClient).cleanup(2000);
      });
      await cleanup();
      expect(await prisma.coreProjectionEvent.findUnique({where:{id:event.id}})).not.toBeNull();
      await prisma.coreProjectionReceipt.createMany({data:['primary','worker'].map(consumerId=>({consumerId,eventId:event.id,generationId:randomUUID(),outcome:'applied'}))});
      await cleanup();
      expect(await prisma.coreProjectionEvent.findUnique({where:{id:event.id}})).toBeNull();
    } finally {
      await prisma.$executeRaw(Prisma.sql`DROP OWNED BY ${role}`);
      await prisma.$executeRaw(Prisma.sql`DROP ROLE ${role}`);
    }
  });

  it('records maintenance truncation tombstones before cascaded fences vanish and rolls them back atomically',async()=>{
    const player=await create();
    const build=await prisma.build.create({data:{playerId:player.id,capturedAt:new Date(),draft:{}}});
    await prisma.playerRatingSource.create({data:{playerId:player.id,buildByTrack:{fixture:build.id}}});
    const before=await prisma.playerImportVersion.findUniqueOrThrow({where:{playerId:player.id}});
    const count=await prisma.coreProjectionEvent.count({where:{playerId:player.id}});
    await expect(prisma.$transaction(async tx=>{
      await tx.$executeRaw`TRUNCATE players CASCADE`;
      const event=await tx.coreProjectionEvent.findFirstOrThrow({where:{playerId:player.id},orderBy:{sequence:'desc'}});
      expect(event).toMatchObject({kind:'deleted',sourceEpoch:before.epoch,sourceRevision:before.sourceRevision+1n});
      throw new Error('Rollback truncation fixture');
    })).rejects.toThrow('Rollback truncation fixture');
    expect(await prisma.player.findUnique({where:{id:player.id}})).not.toBeNull();
    expect(await prisma.coreProjectionEvent.count({where:{playerId:player.id}})).toBe(count);
  });
});

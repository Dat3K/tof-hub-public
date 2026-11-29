import {Prisma,type PrismaClient} from '@prisma/client';
import type {ProjectionEvent,ProjectionStamp} from './projection-source';

export interface ProjectionAcknowledgement extends ProjectionStamp {
  eventId:string;consumerId:string;generation:string;outcome:'applied'|'superseded';
}
/** Only this connection writes acknowledgements/cleanup on authoritative Core. */
export class CoreProjectionOutbox {
  constructor(private readonly primary:PrismaClient) {}
  async interactiveEvents() {
    const rows=await this.primary.$queryRaw<{id:string}[]>`SELECT id FROM public.pending_interactive_projection_events()`;
    return rows.map(row=>row.id);
  }
  async announce(generation:string|null,fingerprint:string|null) {
    await this.primary.$executeRaw`SELECT public.announce_projection_generation(${generation}::uuid,${fingerprint}::text)`;
  }
  async acknowledge(receipt:ProjectionAcknowledgement):Promise<'acknowledged'|'pruned'> {
    return this.primary.$transaction(async tx=>{
      const [event]=await tx.$queryRaw<ProjectionEvent[]>`
        SELECT id,player_id AS "playerId",source_epoch AS "sourceEpoch",source_revision AS "sourceRevision",kind
        FROM public.lock_projection_event(${receipt.eventId}::uuid)`;
      if(!event)return 'pruned'; // Deletion itself required every durable consumer receipt.
      if(event.playerId!==receipt.playerId)throw new Error('Projection receipt belongs to another player');
      const sameEpoch=event.sourceEpoch===receipt.epoch;
      if(sameEpoch&&receipt.revision<event.sourceRevision)throw new Error('Projection receipt is behind its event');
      if(sameEpoch&&event.kind==='deleted'&&!receipt.deleted)throw new Error('Deleted source requires a tombstone projection');
      if(!sameEpoch) {
        const [current]=await tx.$queryRaw<{epoch:string}[]>`SELECT epoch FROM player_import_versions WHERE player_id=${receipt.playerId}`;
        if(current?current.epoch!==receipt.epoch:!receipt.deleted)throw new Error('Superseding projection no longer matches authoritative Core');
      }
      const consumers=await tx.$queryRaw<{id:string}[]>`SELECT id FROM projection_consumers WHERE id=${receipt.consumerId}`;
      if(!consumers.length)throw new Error('Projection consumer is not registered');
      await tx.$executeRaw`INSERT INTO core_projection_receipts(consumer_id,event_id,generation_id,outcome)
        VALUES (${receipt.consumerId},${receipt.eventId}::uuid,${receipt.generation}::uuid,${receipt.outcome})
        ON CONFLICT(consumer_id,event_id) DO UPDATE SET generation_id=EXCLUDED.generation_id,outcome=EXCLUDED.outcome,acknowledged_at=clock_timestamp()`;
      return 'acknowledged';
    },{timeout:15_000,maxWait:15_000});
  }
  async cleanup(batch=500) {
    if(!Number.isSafeInteger(batch)||batch<1||batch>2000)throw new Error('Invalid outbox cleanup batch');
    return this.primary.$executeRaw`DELETE FROM core_projection_events WHERE id IN (
      SELECT e.id FROM core_projection_events e WHERE e.created_at<clock_timestamp()-interval '10 minutes'
      AND NOT EXISTS(SELECT 1 FROM queue_projection_requirements q WHERE q.event_id=e.id)
      AND NOT EXISTS(SELECT 1 FROM projection_consumers c WHERE c.required AND NOT EXISTS
        (SELECT 1 FROM core_projection_receipts r WHERE r.consumer_id=c.id AND r.event_id=e.id))
      -- DELETE takes the row locks itself. SELECT FOR UPDATE would require
      -- granting this receipt-only login an unnecessary UPDATE on events.
      ORDER BY e.sequence LIMIT ${batch})`;
  }
  async status() {
    const consumers=await this.primary.$queryRaw(Prisma.sql`SELECT c.id,c.required,count(e.id)::int AS pending,
      min(e.created_at) AS oldest FROM projection_consumers c LEFT JOIN core_projection_events e ON NOT EXISTS
      (SELECT 1 FROM core_projection_receipts r WHERE r.consumer_id=c.id AND r.event_id=e.id)
      GROUP BY c.id,c.required ORDER BY c.id`);
    const budget=await this.primary.$queryRaw<{enabled:boolean;retainedEvents:bigint;maxEvents:bigint}[]>`SELECT enabled,retained_events AS "retainedEvents",max_events AS "maxEvents"
      FROM core_projection_budget WHERE singleton`;
    return {consumers,budget:budget.map(row=>({...row,retainedEvents:row.retainedEvents.toString(),maxEvents:row.maxEvents.toString()}))};
  }
}

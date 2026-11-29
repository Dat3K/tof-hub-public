import {Prisma,type PrismaClient} from '@prisma/client';
import {ProjectionSourceChanged,type ComputedProjection,type ProjectionEvent,type ProjectionStamp,type SourceTable} from './projection-source';

type Tx=Prisma.TransactionClient;
const tables:SourceTable[]=['players','gear_items','player_names','builds','build_gear'];
// SQL identifiers are literal fragments, never strings supplied to Prisma.raw.
const tableSql:Record<SourceTable,{source:Prisma.Sql;target:Prisma.Sql}>={
  players:{source:Prisma.sql`public.players`,target:Prisma.sql`ranking.players`},
  gear_items:{source:Prisma.sql`public.gear_items`,target:Prisma.sql`ranking.gear_items`},
  player_names:{source:Prisma.sql`public.player_names`,target:Prisma.sql`ranking.player_names`},
  builds:{source:Prisma.sql`public.builds`,target:Prisma.sql`ranking.builds`},
  build_gear:{source:Prisma.sql`public.build_gear`,target:Prisma.sql`ranking.build_gear`},
};
type Generation={id:string;scoringFingerprint:string;state:'building'|'active'|'retired'};

async function dictionaries(tx:Tx,computed:ComputedProjection) {
  const wanted=new Map<string,{kind:string;code:string}>();
  const add=(kind:string,code:string|null|undefined)=>{if(code)wanted.set(`${kind}\0${code}`,{kind,code});};
  add('region',computed.source.player?.region);
  for(const row of computed.gear) {
    add('slot',row.gear.slot);
    for(const score of row.scores){add('track',score.track);add('track',score.sourceTrack);}
  }
  for(const score of computed.players){add('track',score.track);add('track',score.sourceTrack);}
  const codes=new Map<string,number>();
  // The writer holds the local publication lock, so IDs only append and never
  // depend on dictionary insertion order on a different machine.
  const existing=await tx.$queryRaw<{kind:string;code:string;id:number}[]>`SELECT kind,code,id FROM ranking.codes`;
  for(const row of existing)codes.set(`${row.kind}\0${row.code}`,row.id);
  for(const [key,row] of [...wanted].sort(([a],[b])=>a<b?-1:a>b?1:0))if(!codes.has(key)) {
    const [created]=await tx.$queryRaw<{id:number}[]>`INSERT INTO ranking.codes(kind,id,code)
      SELECT ${row.kind},(coalesce(max(id),0)+1)::smallint,${row.code} FROM ranking.codes WHERE kind=${row.kind} RETURNING id`;
    codes.set(key,created.id);
  }
  return (kind:string,code:string|null|undefined)=>code?codes.get(`${kind}\0${code}`)??(()=>{throw new Error('Missing projection dictionary code');})():null;
}

/** Atomic node-local publication. This class never deletes or scores Core rows. */
export class LocalProjectionWriter {
  constructor(private readonly local:PrismaClient,private readonly consumerId:string) {}
  async publish(generationId:string,fingerprint:string,computed:ComputedProjection,event?:ProjectionEvent) {
    return this.local.$transaction(async tx=>{
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(734922)`;
      const [generation]=await tx.$queryRaw<Generation[]>`SELECT id,scoring_fingerprint AS "scoringFingerprint",state
        FROM ranking.generations WHERE id=${generationId}::uuid FOR SHARE`;
      if(!generation||generation.state==='retired'||generation.scoringFingerprint!==fingerprint)throw new Error('Projection generation is not writable by this runtime');
      const {stamp}=computed.source;
      const [current]=await tx.$queryRaw<{epoch:string;revision:bigint}[]>`SELECT epoch,revision
        FROM public.lock_projection_player_version(${stamp.playerId})`;
      if(stamp.deleted?!!current:!current||current.epoch!==stamp.epoch||current.revision!==stamp.revision)throw new ProjectionSourceChanged();
      const [published]=await tx.$queryRaw<{epoch:string;revision:bigint;deleted:boolean}[]>`SELECT source_epoch AS epoch,
        source_revision AS revision,deleted FROM ranking.player_versions WHERE generation=${generationId}::uuid AND player_id=${stamp.playerId}::uuid`;
      if(published?.epoch===stamp.epoch&&published.revision>stamp.revision)throw new ProjectionSourceChanged();
      const unchanged=published?.epoch===stamp.epoch&&published.revision===stamp.revision&&published.deleted===stamp.deleted;
      if(!unchanged) {
        await this.removePlayer(tx,generationId,stamp.playerId);
        if(!stamp.deleted) {
          for(const table of tables) {
            const rows=computed.source.snapshots[table];
            if(rows.length)await tx.$executeRaw(Prisma.sql`INSERT INTO ${tableSql[table].target}
              SELECT source.*,${generationId}::uuid FROM jsonb_populate_recordset(NULL::${tableSql[table].source},${'['+rows.join(',')+']'}::jsonb) source`);
          }
          const code=await dictionaries(tx,computed),region=code('region',computed.source.player!.region);
          let gearRows:Prisma.Sql[]=[];
          const flushGear=async()=>{
            if(gearRows.length)await tx.$executeRaw(Prisma.sql`INSERT INTO ranking.gear_scores
              (generation,gear_item_id,track,slot,region,score,max_score,source_track,updated_at) VALUES ${Prisma.join(gearRows)}`);
            gearRows=[];
          };
          for(const {gear,scores} of computed.gear)for(const score of scores) {
            gearRows.push(Prisma.sql`(${generationId}::uuid,${gear.id}::uuid,
              ${code('track',score.track)}::smallint,${code('slot',gear.slot)}::smallint,${region}::smallint,${score.score}::float8,
              ${score.maxScore}::float8,${code('track',score.sourceTrack)}::smallint,clock_timestamp()::timestamp)`);
            if(gearRows.length===128)await flushGear();
          }
          await flushGear();
          const attribution=computed.source.buildByTrack,known=[...new Set(Object.values(attribution).filter((id):id is string=>!!id))];
          const playerRows=computed.players.map(score=>{
            const buildId=score.track in attribution?attribution[score.track]:known.length===1?known[0]:null;
            if(!(score.track in attribution)&&known.length>1)throw new Error('Historical capture attribution needs reconciliation');
            const pieces=score.gearIds??[];
            return Prisma.sql`(${generationId}::uuid,${stamp.playerId}::uuid,${code('track',score.track)}::smallint,${region}::smallint,
              ${buildId}::uuid,${score.score}::float8,${score.maxScore}::float8,${code('track',score.sourceTrack)}::smallint,
              ARRAY[${pieces.length?Prisma.join(pieces.map(id=>Prisma.sql`${id}::uuid`)):Prisma.empty}]::uuid[],clock_timestamp()::timestamp)`;
          });
          for(let offset=0;offset<playerRows.length;offset+=128)await tx.$executeRaw(Prisma.sql`INSERT INTO ranking.player_scores
            (generation,player_id,track,region,build_id,score,max_score,source_track,gear_ids,updated_at) VALUES ${Prisma.join(playerRows.slice(offset,offset+128))}`);
        }
        await tx.$executeRaw`INSERT INTO ranking.player_versions(generation,player_id,source_epoch,source_revision,deleted)
          VALUES (${generationId}::uuid,${stamp.playerId}::uuid,${stamp.epoch}::uuid,${stamp.revision},${stamp.deleted})
          ON CONFLICT(generation,player_id) DO UPDATE SET source_epoch=EXCLUDED.source_epoch,source_revision=EXCLUDED.source_revision,
          deleted=EXCLUDED.deleted,published_at=clock_timestamp()`;
        if(generation.state==='active')await tx.$executeRaw`UPDATE ranking.control SET revision=revision+1 WHERE singleton`;
      }
      if(event)await this.record(tx,generationId,event,stamp);
      return {published:!unchanged,stamp};
    },{timeout:60_000,maxWait:30_000});
  }
  private async record(tx:Tx,generation:string,event:ProjectionEvent,stamp:ProjectionStamp) {
    const outcome=event.sourceEpoch===stamp.epoch&&event.sourceRevision===stamp.revision&&(event.kind==='deleted')===stamp.deleted?'applied':'superseded';
    await tx.$executeRaw`INSERT INTO ranking.applied_events(event_id,consumer_id,generation,player_id,source_epoch,source_revision,deleted,outcome)
      VALUES (${event.id}::uuid,${this.consumerId},${generation}::uuid,${stamp.playerId}::uuid,${stamp.epoch}::uuid,${stamp.revision},${stamp.deleted},${outcome})
      ON CONFLICT(event_id) DO UPDATE SET generation=EXCLUDED.generation,source_epoch=EXCLUDED.source_epoch,source_revision=EXCLUDED.source_revision,
        deleted=EXCLUDED.deleted,outcome=EXCLUDED.outcome,acknowledged=false,committed_at=clock_timestamp()`;
  }
  async removePlayer(tx:Tx,generation:string,playerId:string) {
    await tx.$executeRaw`DELETE FROM ranking.gear_scores WHERE generation=${generation}::uuid AND gear_item_id IN
      (SELECT id::uuid FROM ranking.gear_items WHERE generation=${generation}::uuid AND player_id=${playerId})`;
    await tx.$executeRaw`DELETE FROM ranking.player_scores WHERE generation=${generation}::uuid AND player_id=${playerId}::uuid`;
    await tx.$executeRaw`DELETE FROM ranking.build_gear WHERE generation=${generation}::uuid AND build_id IN
      (SELECT id FROM ranking.builds WHERE generation=${generation}::uuid AND player_id=${playerId})`;
    for(const table of ['gear_items','player_names','builds'] as const)await tx.$executeRaw(Prisma.sql`DELETE FROM ${tableSql[table].target}
      WHERE generation=${generation}::uuid AND player_id=${playerId}`);
    await tx.$executeRaw`DELETE FROM ranking.players WHERE generation=${generation}::uuid AND id=${playerId}`;
  }
}

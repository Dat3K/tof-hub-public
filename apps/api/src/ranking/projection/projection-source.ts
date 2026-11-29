import {randomUUID} from 'node:crypto';
import {Prisma,type PrismaClient} from '@prisma/client';
import {PrismaPlayerStoreRepository} from '../../players/prisma-player-store.repository';
import {PlayerImportPlan} from '../../players/player-import-plan';
import {PlayerStoreService} from '../../players/player-store.service';
import type {StoredPlayer,StoredGear,TrackScore} from '../../players/player-store.repository';
import type {ScoringCatalog} from '../../players/scoring-catalog';
import {withBestTracks} from '../best-tracks';

export type ProjectionStamp={playerId:string;epoch:string;revision:bigint;deleted:boolean};
export type SourceTable='players'|'gear_items'|'player_names'|'builds'|'build_gear';
export interface ProjectionSource {
  stamp:ProjectionStamp;
  player:StoredPlayer|null;
  gear:StoredGear[];
  buildByTrack:Record<string,string|null>;
  /** JSON text preserves PostgreSQL bigint/decimal values without JS rounding. */
  snapshots:Record<SourceTable,string[]>;
}
export interface ProjectionEvent {id:string;playerId:string;sourceEpoch:string;sourceRevision:bigint;kind:'changed'|'deleted'}
export class ProjectionSourceChanged extends Error {
  constructor(){super('Projection source changed; recompute the player');this.name='ProjectionSourceChanged';}
}

/** Read the local committed Core/subscriber snapshot, never a max-sequence approximation. */
export class ProjectionSourceReader {
  constructor(private readonly source:PrismaClient) {}
  read(playerId:string,event?:ProjectionEvent):Promise<ProjectionSource> {
    return this.source.$transaction(async tx=>{
      const repository=new PrismaPlayerStoreRepository(tx),player=await repository.findPlayerById(playerId);
      const snapshots:ProjectionSource['snapshots']={players:[],gear_items:[],player_names:[],builds:[],build_gear:[]};
      if(!player) {
        const [tombstone]=await tx.$queryRaw<{epoch:string;revision:bigint}[]>`
          SELECT epoch,source_revision AS revision FROM player_import_tombstones WHERE player_id=${playerId}`;
        if(!tombstone)throw new ProjectionSourceChanged();
        return {stamp:{playerId,...tombstone,deleted:true},player:null,gear:[],buildByTrack:{},snapshots};
      }
      const [version]=await tx.$queryRaw<{epoch:string;revision:bigint}[]>`
        SELECT epoch,source_revision AS revision FROM player_import_versions WHERE player_id=${playerId}`;
      if(!version||event&&event.sourceEpoch===version.epoch&&event.sourceRevision>version.revision)throw new ProjectionSourceChanged();
      const gear=await repository.listGear(playerId);
      const [attribution]=await tx.$queryRaw<{value:Record<string,string|null>}[]>`
        SELECT build_by_track AS value FROM player_rating_sources WHERE player_id=${playerId}`;
      // Keep current and score-referenced captures. Private upload/name-observation
      // ledgers are intentionally absent from the local ranking snapshots.
      const builds=Prisma.sql`SELECT b.* FROM public.builds b WHERE b.player_id=${playerId} AND
        (b.is_current OR EXISTS (SELECT 1 FROM player_rating_sources s,jsonb_each_text(s.build_by_track) v
          WHERE s.player_id=${playerId} AND v.value=b.id))`;
      const queries:Record<SourceTable,Prisma.Sql>={
        players:Prisma.sql`SELECT p.* FROM public.players p WHERE p.id=${playerId}`,
        gear_items:Prisma.sql`SELECT g.* FROM public.gear_items g WHERE g.player_id=${playerId}`,
        player_names:Prisma.sql`SELECT n.* FROM public.player_names n WHERE n.player_id=${playerId}`,
        builds,
        build_gear:Prisma.sql`SELECT g.* FROM public.build_gear g JOIN (${builds}) b ON b.id=g.build_id`,
      };
      for(const table of Object.keys(queries) as SourceTable[]) {
        const rows=await tx.$queryRaw<{value:string}[]>(Prisma.sql`SELECT row_to_json(snapshot)::text AS value FROM (${queries[table]}) snapshot`);
        snapshots[table]=rows.map(row=>row.value);
      }
      return {stamp:{playerId,...version,deleted:false},player,gear,buildByTrack:attribution?.value??{},snapshots};
    },{isolationLevel:Prisma.TransactionIsolationLevel.RepeatableRead,timeout:30_000,maxWait:15_000});
  }
}

export interface ComputedProjection {
  source:ProjectionSource;
  gear:{gear:StoredGear;scores:TrackScore[]}[];
  players:TrackScore[];
}
/** Reuse the existing whole-player scoring algorithm, without opening a write transaction. */
export async function computeProjection(source:ProjectionSource,catalog:ScoringCatalog):Promise<ComputedProjection> {
  if(!source.player)return {source,gear:[],players:[]};
  const plan=new PlayerImportPlan({player:source.player,gear:source.gear,gearScores:[],currentBuildGearIds:[],scoredGearIds:[],upload:null},randomUUID);
  await new PlayerStoreService(plan,catalog).rescoreAll();
  const result:ComputedProjection={source,gear:[],players:[]};
  for(const action of plan.actions) {
    if(action.method==='saveGearScores')result.gear.push({gear:action.args[0],scores:withBestTracks(action.args[2])});
    else if(action.method==='savePlayerScores')result.players=withBestTracks(action.args[3]);
    else throw new Error('Projection scoring attempted an authoritative source mutation');
  }
  return result;
}

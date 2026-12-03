import {Prisma,type PlayerScore} from '@prisma/client';
import {playerSearchSql} from '../../players/player-search';
import type {RankingQuery} from '../ranking.service';

type Client=Pick<Prisma.TransactionClient,'$queryRaw'|'player'>;
/** Match PlayerTopEntry.updatedAt: the newest observation among the scored pieces, with the legacy equipped fallback. */
export const playerObservationDateSql=Prisma.sql`coalesce((SELECT max(observed.last_seen_at) FROM gear_items observed
  WHERE observed.player_id=s.player_id::text AND
    (CASE WHEN cardinality(s.gear_ids)>0 THEN observed.id=ANY(s.gear_ids::text[]) ELSE observed.equipped END)),s.updated_at)`;
const codeId=(kind:'track'|'region',code:string)=>Prisma.sql`(SELECT id FROM ranking_read.codes WHERE kind=${kind} AND code=${code})`;
const visiblePlayers=Prisma.sql`FROM ranking_read.native_player_scores s JOIN players p ON p.id=s.player_id::text`;
const baseWhere=(track:string,region?:string)=>Prisma.sql`s.track=${codeId('track',track)} AND NOT p.hidden AND cardinality(s.gear_ids)>0
  ${region?Prisma.sql`AND s.region=${codeId('region',region)}`:Prisma.empty}`;
const count=async(client:Client,where:Prisma.Sql)=>{
  const [row]=await client.$queryRaw<{count:bigint}[]>(Prisma.sql`SELECT count(*) AS count ${visiblePlayers} WHERE ${where}`);
  return Number(row.count);
};

/** Keep the existing DTO/owner hydration, with native nonempty filters and key order. */
export async function localPlayerPage(client:Client,query:RankingQuery,track:string) {
  const offset=query.offset??0,ascending=query.sort==='grv-asc';
  const filtered=Prisma.sql`${baseWhere(track,query.region)}
    ${query.verified?Prisma.sql`AND p.self_capture_at IS NOT NULL`:Prisma.empty}
    ${query.q?Prisma.sql`AND (${playerSearchSql(query.q)})`:Prisma.empty}`;
  const direction=ascending?Prisma.sql`ASC`:Prisma.sql`DESC`;
  const order=Prisma.sql`${query.sort==='cs'||query.sort==='cs-asc'?Prisma.sql`coalesce(p.max_combat_score,p.combat_score) ${query.sort==='cs-asc'?Prisma.sql`ASC`:Prisma.sql`DESC`} NULLS LAST,`:Prisma.empty}
    ${query.sort==='updated'||query.sort==='updated-asc'?Prisma.sql`${playerObservationDateSql} ${query.sort==='updated-asc'?Prisma.sql`ASC`:Prisma.sql`DESC`} NULLS LAST,`:Prisma.empty}
    ${query.sort==='name-asc'||query.sort==='name-desc'?Prisma.sql`p.nickname ${query.sort==='name-asc'?Prisma.sql`ASC`:Prisma.sql`DESC`},`:Prisma.empty}
    s.score ${direction},s.max_score ${direction},s.player_id ${ascending?Prisma.sql`DESC`:Prisma.sql`ASC`}`;
  const [scores,total,overall]=await Promise.all([
    client.$queryRaw<PlayerScore[]>(Prisma.sql`SELECT s.player_id::text AS "playerId",${track}::text AS track,
      (SELECT code FROM ranking_read.codes WHERE kind='region' AND id=s.region) AS region,s.build_id::text AS "buildId",
      s.score,s.max_score AS "maxScore",(SELECT code FROM ranking_read.codes WHERE kind='track' AND id=s.source_track) AS "sourceTrack",
      s.gear_ids::text[] AS "gearIds",s.updated_at AS "updatedAt"
      ${visiblePlayers} WHERE ${filtered} ORDER BY ${order} LIMIT ${query.limit} OFFSET ${offset}`),
    offset?Promise.resolve(undefined):count(client,filtered),
    // Overall remains every visible owner with any stored piece, independent of
    // score-track eligibility. Reuse the existing relation contract unchanged.
    offset?Promise.resolve(undefined):client.player.count({where:{hidden:false,gear:{some:{}}}}),
  ]);
  const players=scores.length?await client.player.findMany({where:{id:{in:scores.map(row=>row.playerId)}},include:{gear:true}}):[];
  const byId=new Map(players.map(player=>[player.id,player]));
  const rows=scores.map(row=>{
    const player=byId.get(row.playerId);
    if(!player)throw new Error('Local player snapshot changed inside one ranking transaction');
    return {...row,player};
  });
  return {rows,total,overall};
}

/** Search and verification change membership, never an existing player's GRV rank. */
export async function localPlayerRanks(client:Client,query:RankingQuery,track:string,ids:string[]) {
  if(!ids.length)return {};
  const rows=await client.$queryRaw<{id:string;rank:bigint}[]>(Prisma.sql`SELECT ranked.id,ranked.rank FROM (
    SELECT s.player_id::text AS id,row_number() OVER (ORDER BY s.score DESC,s.max_score DESC,s.player_id ASC) AS rank
    ${visiblePlayers} WHERE ${baseWhere(track,query.places==='global'?undefined:query.region)}
  ) ranked WHERE ranked.id IN (${Prisma.join([...new Set(ids)].sort())})`);
  return Object.fromEntries(rows.map(row=>[row.id,Number(row.rank)]));
}

export function localPlayerAbove(client:Client,query:RankingQuery,track:string,score:number) {
  return count(client,Prisma.sql`${baseWhere(track,query.places==='global'?undefined:query.region)} AND s.score>${score}`);
}

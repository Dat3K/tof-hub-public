import {Prisma} from '@prisma/client';
import {playerSearchSql} from '../../players/player-search';
import type {RankingQuery} from '../ranking.service';

type Client=Pick<Prisma.TransactionClient,'$queryRaw'|'gearItem'>;
type Score={gearItemId:string;track:string;score:number;maxScore:number;sourceTrack:string|null;updatedAt:Date};
export const knownGearBaseSql=Prisma.sql`(g.source='self' AND jsonb_path_exists(g.stats_before_titan, '$[*] ? (@ != null)'))`;
const codeId=(kind:'track'|'region'|'slot',code:string)=>Prisma.sql`(SELECT id FROM ranking_read.codes WHERE kind=${kind} AND code=${code})`;
const visibleGear=Prisma.sql`FROM ranking_read.native_gear_scores s
  JOIN gear_items g ON g.id=s.gear_item_id::text JOIN players p ON p.id=g.player_id`;
const baseWhere=(track:string,region?:string,slot?:string)=>Prisma.sql`s.track=${codeId('track',track)} AND NOT p.hidden
  ${region?Prisma.sql`AND s.region=${codeId('region',region)}`:Prisma.empty}
  ${slot?Prisma.sql`AND s.slot=${codeId('slot',slot)}`:Prisma.empty}`;
const count=async(client:Client,where:Prisma.Sql)=>{
  const [row]=await client.$queryRaw<{count:bigint}[]>(Prisma.sql`SELECT count(*) AS count ${visibleGear} WHERE ${where}`);
  return Number(row.count);
};

/** Same board contract, with dictionary lookups as constants and native key ordering. */
export async function localGearPage(client:Client,query:RankingQuery,track:string,overallTrack:string) {
  const offset=query.offset??0,base=baseWhere(track,query.region,query.slot);
  const search=query.q?Prisma.sql`AND (${playerSearchSql(query.q)}
    ${query.slots?.length?Prisma.sql`OR s.slot IN (SELECT id FROM ranking_read.codes WHERE kind='slot' AND code IN (${Prisma.join(query.slots)}))`:Prisma.empty})`:Prisma.empty;
  const filtered=Prisma.sql`${base} ${query.verified?Prisma.sql`AND ${knownGearBaseSql}`:Prisma.empty} ${search}`;
  const ascending=query.sort==='grv-asc',direction=ascending?Prisma.sql`ASC`:Prisma.sql`DESC`;
  const order=Prisma.sql`${query.sort==='aug'||query.sort==='aug-asc'?Prisma.sql`g.augment_count ${query.sort==='aug'?Prisma.sql`DESC`:Prisma.sql`ASC`} NULLS LAST,`:Prisma.empty}
    ${query.sort==='updated'||query.sort==='updated-asc'?Prisma.sql`g.last_seen_at ${query.sort==='updated-asc'?Prisma.sql`ASC`:Prisma.sql`DESC`},`:Prisma.empty}
    ${query.sort==='name-asc'||query.sort==='name-desc'?Prisma.sql`p.nickname ${query.sort==='name-asc'?Prisma.sql`ASC`:Prisma.sql`DESC`},`:Prisma.empty}
    s.score ${direction},s.max_score ${direction},s.gear_item_id ${ascending?Prisma.sql`DESC`:Prisma.sql`ASC`}`;
  const total=offset?Promise.resolve(undefined):count(client,filtered);
  const sameCount=track===overallTrack&&!query.slot&&!query.region&&!query.q&&!query.verified;
  const [scores,matched,overall]=await Promise.all([
    client.$queryRaw<Score[]>(Prisma.sql`SELECT s.gear_item_id::text AS "gearItemId",${track}::text AS track,s.score,s.max_score AS "maxScore",
      (SELECT code FROM ranking_read.codes WHERE kind='track' AND id=s.source_track) AS "sourceTrack",s.updated_at AS "updatedAt"
      ${visibleGear} WHERE ${filtered} ORDER BY ${order} LIMIT ${query.limit} OFFSET ${offset}`),
    total,offset?Promise.resolve(undefined):sameCount?total:count(client,baseWhere(overallTrack)),
  ]);
  const gear=scores.length?await client.gearItem.findMany({where:{id:{in:scores.map(row=>row.gearItemId)}},include:{player:true}}):[];
  const byId=new Map(gear.map(item=>[item.id,item]));
  const rows=scores.map(row=>{
    const item=byId.get(row.gearItemId);
    if(!item)throw new Error('Local gear snapshot changed inside one ranking transaction');
    return {...row,gear:item};
  });
  return {rows,total:matched,overall};
}

export function localGearAbove(client:Client,query:RankingQuery,track:string,score:number) {
  return count(client,Prisma.sql`${baseWhere(track,query.places==='global'?undefined:query.region,query.slot)} AND s.score>${score}`);
}

/** Search/verification affect membership, never the rank of an existing piece. */
export async function localGearRanks(client:Client,query:RankingQuery,track:string,ids:string[],perSlot:boolean) {
  // The public legacy lookup accepts unknown text IDs. Ignore non-UUID values
  // before native casts rather than turning a missing piece into a SQL error.
  const canonical=ids.filter(id=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id));
  if(!canonical.length)return {};
  const region=query.places==='global'?undefined:query.region;
  const membership=Prisma.join([...new Set(canonical)].sort());
  const statement=perSlot?Prisma.sql`SELECT target.gear_item_id::text AS id,(
    SELECT count(*)+1 ${visibleGear}
    WHERE ${baseWhere(track,region)} AND s.slot=target.slot AND s.score>=target.score
      AND (s.score>target.score OR (s.score=target.score AND
        (s.max_score>target.max_score OR (s.max_score=target.max_score AND s.gear_item_id<target.gear_item_id))))
    ) AS rank FROM ranking_read.native_gear_scores target
    JOIN gear_items g ON g.id=target.gear_item_id::text JOIN players p ON p.id=g.player_id
    WHERE target.track=${codeId('track',track)} AND target.gear_item_id IN (SELECT requested.value::uuid FROM unnest(ARRAY[${membership}]::text[]) AS requested(value))
      AND NOT p.hidden ${region?Prisma.sql`AND target.region=${codeId('region',region)}`:Prisma.empty}`
    :Prisma.sql`SELECT ranked.id,ranked.rank FROM (
      SELECT s.gear_item_id::text AS id,row_number() OVER (ORDER BY s.score DESC,s.max_score DESC,s.gear_item_id ASC) AS rank
      ${visibleGear} WHERE ${baseWhere(track,region,query.slot)}
    ) ranked WHERE ranked.id IN (${membership})`;
  const rows=await client.$queryRaw<{id:string;rank:bigint}[]>(statement);
  return Object.fromEntries(rows.map(row=>[row.id,Number(row.rank)]));
}

import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {CachedRanking} from '../cache/ranking-cache.service';
import type {GearTopEntry,PlayerTopEntry} from '../ranking.service';

export const COMPUTE_PROTOCOL='tof-ranking-compute-v1';
export const MAX_COMPUTE_BYTES=2*1024*1024;
export const ComputeVersionSchema=z.object({
  consumer:z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  release:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}$/),
  fingerprint:z.string().regex(/^[a-f0-9]{64}$/),
  generation:z.uuid(),revision:z.string().regex(/^\d+$/),coreRevision:z.string().regex(/^\d+$/),
  pioneerRevision:z.string().regex(/^\d+$/).optional(),
  completionRevision:z.string().regex(/^\d+$/).optional(),updating:z.boolean().optional(),
}).strict();
export type ComputeVersion=z.infer<typeof ComputeVersionSchema>;
export const ComputeRequestSchema=z.object({
  protocol:z.literal(COMPUTE_PROTOCOL),board:z.enum(['players','gear']),
  // Use the public parser after decoding: this deliberately carries no identity or credentials.
  query:z.record(z.string(),z.string().max(256)).refine(value=>Object.keys(value).length<=16),
  expectedVersion:ComputeVersionSchema,
  deadline:z.number().int().positive(),
}).strict();

/** Include node identity, release, algorithm and snapshot; local counters alone are not comparable. */
export function computeVersionKey(version:ComputeVersion) {
  return createHash('sha256').update(JSON.stringify([
    COMPUTE_PROTOCOL,version.consumer,version.release,version.fingerprint,
    version.generation,version.revision,version.coreRevision,version.pioneerRevision??'0',version.completionRevision??'0',
  ])).digest('hex');
}
export function snapshotAtLeast(expected:ComputeVersion,actual:ComputeVersion) {
  return expected.consumer===actual.consumer&&expected.release===actual.release&&expected.fingerprint===actual.fingerprint&&expected.generation===actual.generation
    &&BigInt(actual.revision)>=BigInt(expected.revision)&&BigInt(actual.coreRevision)>=BigInt(expected.coreRevision)
    &&BigInt(actual.pioneerRevision??'0')>=BigInt(expected.pioneerRevision??'0')&&BigInt(actual.completionRevision??'0')>=BigInt(expected.completionRevision??'0');
}

const nullableText=z.string().nullable();
const gear=z.object({
  id:z.string(),slot:z.string(),itemId:z.string(),stars:z.number(),enhancement:z.number(),
  titan:z.boolean(),augmented:z.boolean(),rareId:nullableText,rareLevel:z.number().nullable(),
  stats:z.unknown(),statsBeforeTitan:z.unknown(),augments:z.unknown(),lastSeenAt:z.string(),source:z.string(),
  augmentCount:z.number().nullable(),ownerNickname:nullableText.optional(),ownerRegion:nullableText.optional(),ownerServerId:nullableText.optional(),
}).passthrough();
const player=z.object({nickname:nullableText,uid:nullableText,region:nullableText,serverId:nullableText}).passthrough();
const base={rank:z.number().int().positive(),score:z.number().finite(),maxScore:z.number().finite(),track:z.string()};
const playerEntry=z.object({...base,player:player.extend({combatScore:z.number().nullable(),maxCombatScore:z.number().nullable()}),
  buildId:nullableText,updatedAt:z.string(),gear:z.array(gear).max(32)}).passthrough();
const gearEntry=z.object({...base,player,gear}).passthrough();
const resultBase={available:z.literal(true),total:z.number().int().nonnegative().optional(),
  overall:z.number().int().nonnegative().optional(),databaseEmpty:z.boolean().optional(),updating:z.boolean().optional()};
export const ComputeResponseSchema=z.discriminatedUnion('board',[
  z.object({protocol:z.literal(COMPUTE_PROTOCOL),board:z.literal('players'),version:ComputeVersionSchema,
    result:z.object({...resultBase,entries:z.array(playerEntry).max(100)}).passthrough()}).strict(),
  z.object({protocol:z.literal(COMPUTE_PROTOCOL),board:z.literal('gear'),version:ComputeVersionSchema,
    result:z.object({...resultBase,entries:z.array(gearEntry).max(100)}).passthrough()}).strict(),
]);
export type ComputeResponse={protocol:typeof COMPUTE_PROTOCOL;version:ComputeVersion}&(
  {board:'players';result:CachedRanking<PlayerTopEntry>}|{board:'gear';result:CachedRanking<GearTopEntry>});

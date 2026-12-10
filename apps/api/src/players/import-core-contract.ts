import {z} from 'zod';
import type {PlayerImportAction} from './player-import-plan';

export const IMPORT_CORE_PROTOCOL='tof-import-core-v1';
export const MAX_IMPORT_CORE_BYTES=4*1024*1024;
const id=z.string().min(1).max(128),hash=z.string().regex(/^[a-f0-9]{64}$/);
const finite=z.number().finite(),text=z.string().max(4096),nullableText=text.nullable();
const date=z.union([z.date(),z.iso.datetime({offset:true}).transform(value=>new Date(value))]);
const integer=z.union([z.bigint(),z.string().regex(/^-?\d{1,24}$/).transform(value=>BigInt(value))]);
const json=z.json();
const stat=z.object({type:z.string().min(1).max(128),value:finite}).strict();
const playerFields={uid:z.string().regex(/^\d{1,24}$/).nullable(),roleId:z.string().regex(/^\d{1,24}$/).nullable(),
  nickname:nullableText,serverId:nullableText,region:nullableText,level:finite.nullable(),crew:nullableText,titleId:nullableText,
  avatarId:nullableText,avatarFrameId:nullableText,combatScore:finite.nullable(),maxCombatScore:finite.nullable(),
  totalRecharge:integer.nullable(),maxCombatScoreAt:date.nullable().optional(),selfCaptureAt:date.nullable().optional(),
  firstSeenAt:date,lastSeenAt:date,accountStats:z.record(z.string().max(128),finite.nullable()).nullable(),accountStatsAt:date.nullable()};
const fields=z.object(playerFields).partial().strict();
const gearFields={playerId:id,slot:id,itemId:id,instanceId:nullableText,fingerprint:hash,stars:finite,enhancement:finite,
  titan:z.boolean(),rareId:nullableText,rareLevel:finite.nullable(),stats:z.array(stat).max(128),
  statsBeforeTitan:z.array(finite.nullable()).max(128).nullable(),augments:z.array(stat).max(128),
  equipped:z.boolean(),source:z.string().max(128),firstSeenAt:date,lastSeenAt:date,augmented:z.boolean(),augmentCount:finite.nullable()};
const gear=z.object({id,...gearFields});
const write=z.object({...gearFields,seenAt:date}).omit({firstSeenAt:true}).strict();
const update=z.object(gearFields).omit({playerId:true}).partial().strict();
const upload=z.object({kind:z.enum(['inspect','build','build-mmo']),fileSha256:hash,exporterName:z.string().max(128),
  exporterVersion:z.string().max(128),ipHash:hash,ip:z.string().max(128).nullable().optional()}).strict();
const creation=z.object({id}).strict().nullish().transform(value=>value??undefined);
const score=z.object({track:z.string().max(128),score:finite,maxScore:finite,sourceTrack:z.string().max(128).optional(),
  selectionValue:finite.optional(),gearIds:z.array(id).max(4096).optional()}).strict();
const build=z.object({playerId:id,uploadId:id.nullable(),capturedAt:date,combatScore:finite.nullable(),element:nullableText,
  role:nullableText,draft:json,gear:z.array(z.object({slot:id,gearId:id}).strict()).max(128)}).strict();
const action=<M extends string,S extends z.ZodType>(method:M,args:S)=>z.object({method:z.literal(method),args,expectedId:id.nullable().optional()}).strict();
// Source commits never transport the intermediate gear score rows.
export const ImportActionSchema=z.discriminatedUnion('method',[
  action('createPlayer',z.tuple([fields.extend({firstSeenAt:date,lastSeenAt:date}),creation])),
  action('updatePlayer',z.tuple([id,fields])),action('touchName',z.tuple([id,text,date])),
  action('createUpload',z.tuple([upload.extend({playerId:id}),creation])),
  action('upsertGear',z.tuple([write,id.nullable(),creation])),
  action('replaceEquipped',z.tuple([id,z.array(id).max(128),z.array(id).max(4096)])),
  action('updateGear',z.tuple([id,update])),action('absorbGear',z.tuple([id,z.array(id).max(4096)])),
  action('deleteGear',z.tuple([z.array(id).max(4096)])),action('createBuild',z.tuple([build,creation])),
  action('savePlayerScores',z.tuple([id,nullableText,id.nullable(),z.array(score).max(512)])),
]);
export const ImportIdentitySchema=z.object({uid:z.string().regex(/^\d{1,24}$/).optional(),roleId:z.string().regex(/^\d{1,24}$/).optional()})
  .strict().refine(value=>!!value.uid||!!value.roleId);
export const ImportUnitSchema=z.object({lease:z.object({jobId:id,workerId:id,version:z.number().int().positive()}).strict(),
  key:z.string().regex(/^profile(?::\d+)?$/),inputHash:hash,advance:z.boolean().optional(),projectionFingerprint:hash}).strict();
const version=z.object({playerId:id,epoch:id,sourceRevision:integer,projectionRevision:integer}).strict();
export const ImportFenceSchema=z.object({state:z.object({player:z.object({id}).strict().nullable()}).strict(),version:version.nullable()}).strict()
  .refine(value=>(value.state.player?.id??null)===(value.version?.playerId??null),'Player and version must identify the same snapshot');
export const ImportReadSchema=z.object({state:z.object({player:z.object({id,...playerFields}).nullable(),gear:z.array(gear).max(8192),
  gearScores:z.array(z.object({gearId:id,track:z.string(),score:finite})).max(65536),currentBuildGearIds:z.array(id).max(8192),currentBuildAt:date.nullable().optional(),
  scoredGearIds:z.array(id).max(8192),upload:z.object({kind:z.string(),fileSha256:hash,id,buildId:id.nullable()}).nullable()}).strict(),version:version.nullable()}).strict()
  .refine(value=>(value.state.player?.id??null)===(value.version?.playerId??null),'Player and version must identify the same snapshot');
export const ImportResultSchema=z.object({playerId:id,duplicate:z.boolean(),gearStored:z.number().int().min(0).max(8192),
  backpackStored:z.number().int().min(0).max(8192).optional(),buildId:id.nullable(),stale:z.boolean()}).strict();
const common={protocol:z.literal(IMPORT_CORE_PROTOCOL),release:z.string().min(1).max(128),fingerprint:hash,
  identity:ImportIdentitySchema,unit:ImportUnitSchema,deadline:z.number().int().positive()};
export const ImportStateRequestSchema=z.object({...common,upload:upload.optional()}).strict();
export const ImportCommitRequestSchema=z.object({...common,read:ImportFenceSchema,
  actions:z.array(ImportActionSchema).max(32768),result:ImportResultSchema}).strict();
export type ImportCommitRequest=z.infer<typeof ImportCommitRequestSchema>;
export function sourceImportActions(actions:readonly PlayerImportAction[]) {
  return actions.filter(action=>action.method!=='saveGearScores');
}
/** JSON dates have their normal ISO representation; bigint never passes through Number. */
export function importCoreJson(value:unknown) {
  const text=JSON.stringify(value,(_key,item)=>typeof item==='bigint'?item.toString():item);
  if(Buffer.byteLength(text)>MAX_IMPORT_CORE_BYTES)throw new Error('Import Core message exceeds budget');
  return text;
}

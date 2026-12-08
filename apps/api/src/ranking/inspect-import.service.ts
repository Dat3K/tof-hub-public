import {PlayerImportEntrySchema as playerSchema,PlayerImportBundleSchema} from '@tof-hub/contracts';
import {prepareJsonImportBytes} from '../import/json-import';
import {UploadViolation} from '../security/abuse.service';
import {BadRequestException,HttpException,Inject,Injectable,Logger,type OnModuleInit,Optional,ServiceUnavailableException} from '@nestjs/common';
import {JobQueueService,hashIp,type JobExecution} from '../queue/job-queue.service';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {withAuthenticatedEnvelopeStream,IMPORT_KEY_ID,loadImportKey} from '../import/sealed-envelope';
import {StreamedEnvelope} from '../import/streamed-envelope';
import {jsonRecordStream} from '../import/json-record-stream';
import {sealedFileBuffer,SealedFileError} from '../import/sealed-file';
import {BinaryPayloadReadError} from '../database/binary-payload';
import {PLAYER_STORE} from '../players/players.module';
import {ForeignRegionError,RefusedServerError,type PlayerStoreService} from '../players/player-store.service';
import {scoringFingerprint} from '../players/scoring-revision';
import {snapshotFromInspect,type InspectPayload} from '../players/inspect-snapshot';
import {SEALED_FILES,CaptureSessionSchema,canPublishGearCapture,isPioneerCapture,isBlockedCaptureClient,resolveCaptureScan,resolvePlayerServer,type CaptureSession} from '@tof-hub/contracts';
import {PioneerService} from './pioneer/pioneer.service';
import {loadScoringCatalog} from '../players/scoring-catalog';
import {importProjectionFingerprint,importWriteMode} from '../players/source-import';
import {captureGearSnapshot} from '../players/capture-snapshot';
import {TestAccountsService,canonicalTestDistribution,testObservationInterval,type TestAccountObservation} from '../players/test-accounts.service';
import {captureObservationScan,outdatedCaptureApp,testCaptureDistribution} from '../import/capture-import-policy';
import {NegativeCombatScoreService,type NegativeCombatScoreObservation} from '../players/negative-combat-score.service';
import {NotificationsService} from '../notifications/notifications.service';

/** Decrypted bundle limit; the sealed file limit is checked by StreamedEnvelope. */
const MAX_PLAYERS_PLAINTEXT_BYTES=96*1024*1024;
const MAX_PLAYERS=5000;

/** Pin recovery to the code/catalog that admitted the file, not a mutable node name. */
export function recoveryVersion() {
  const catalog=loadScoringCatalog(),hash=createHash('sha256').update(catalog?scoringFingerprint(catalog):'no-scoring-catalog');
  hash.update('\0import-write-mode:'+importWriteMode());
  hash.update('\0projection:'+(importProjectionFingerprint(catalog)??'legacy'));
  for(const name of ['inspect-import.service','pioneer/pioneer.service','pioneer/pioneer-store','../players/test-accounts.service',
    '../players/negative-combat-score.service','../players/inspect-snapshot','../players/capture-snapshot',
    '../players/player-store.service','../players/prisma-player-store.repository','../players/prisma-player-import','../players/player-import-plan','../players/scoring-revision','../players/source-import',
    '../import/json-import','../import/capture-import-policy','../import/sealed-envelope','../import/streamed-envelope','../import/sealed-file',
    '../import/json-record-stream','../security/json-safety','../database/binary-payload','../notifications/notification-import-files','../database/job-unit']) {
    const base=path.resolve(__dirname,name),file=fs.existsSync(base+'.js')?base+'.js':base+'.ts';
    hash.update(name).update('\0').update(fs.readFileSync(file)).update('\0');
  }
  return `players-v1:${hash.digest('hex')}`;
}

function invalidPlayer(error:unknown) {
  return error instanceof z.ZodError||error instanceof ForeignRegionError||error instanceof RefusedServerError
    ||(error instanceof HttpException&&[400,422].includes(error.getStatus()));
}

/** Preserve the actual source refusal, rather than calling every unresolved client a test server. */
function captureAdmissionError(scan:CaptureSession|undefined,expectedPioneer?:boolean) {
  const source=resolveCaptureScan(scan);
  const mismatch=isBlockedCaptureClient(source)||(expectedPioneer!==undefined&&isPioneerCapture(source)!==expectedPioneer);
  const code=mismatch?'CAPTURE_POOL_MISMATCH':'CAPTURE_CLIENT_UNRESOLVED';
  const reason=mismatch?'the source client does not match this import pool'
    :'the game client or environment could not be verified; update the capture app and start a new capture from the running game';
  return new BadRequestException({message:`Players capture cannot enter Ranking: ${reason}.`,
    code,environment:source?.environment??'unknown',distribution:source?.distribution??'unknown',installStatus:source?.install?.status??'unknown'});
}

const bundleObjectSchema=z.object(PlayerImportBundleSchema.shape).passthrough();
const bundleHeaderSchema=bundleObjectSchema.omit({players:true});
const streamLimits={maxBytes:MAX_PLAYERS_PLAINTEXT_BYTES,maxItems:MAX_PLAYERS,maxRecordBytes:4*1024*1024,maxMetadataBytes:1024*1024};
async function* readProfiles(read:()=>AsyncIterable<Uint8Array>) {
  for await(const event of jsonRecordStream(read(),'players',streamLimits))if(event.kind==='item')yield event.value;
}

export interface InspectImportPlayer {
  uid: string | null;
  name: string | null;
  gear: number;
  status: 'new' | 'repeated' | 'rejected' | 'observed';
}

export interface InspectImportResult {
  collectorUid?: string;
  files: number;
  stored: number;
  duplicates: number;
  rejected: number;
  region?: string | null;
  server?: string | null;
  players: InspectImportPlayer[];
  observationsOnly?:boolean;
  observed?:number;
}

/** Compact private history kept after the uploaded file and queue payload are cleared. */
export function playersImportQueueSummary(result:InspectImportResult) {
  return {
    ...(result.collectorUid ? {collectorUid:result.collectorUid} : {}),
    total:result.players.length,
    stored:result.stored,
    duplicates:result.duplicates,
    rejected:result.rejected,
    region:result.region??null,
    server:result.server??null,
    players:result.players.map(({uid,name,gear,status})=>({uid,name,gear,status})),
    ...(result.observationsOnly?{observationsOnly:true,observed:result.observed??0,files:result.files}:{}),
  };
}

import {RankingCacheService} from './cache/ranking-cache.service';
import {RankingCacheWarmupService} from './cache/ranking-cache-warmup.service';

/**
 * `players-<date>.tofplayers` from the capture app: one sealed text file with every observed player.
 * A file that fails the first gate (size, text, signature, JSON), the envelope schema, the key or the AES-GCM tag is
 * refused as a whole before any player is read; then each player is validated and stored on its own.
 */
@Injectable()
export class InspectImportService implements OnModuleInit {
  private readonly privateKey=loadImportKey();
  private readonly logger=new Logger('InspectImport');
  constructor(@Optional() @Inject(PLAYER_STORE) private readonly store:PlayerStoreService|null=null,@Optional() @Inject(JobQueueService) private readonly queue:JobQueueService|null=null,@Optional() @Inject(PioneerService) private readonly pioneer:PioneerService|null=null,@Optional() @Inject(TestAccountsService) private readonly testAccounts:TestAccountsService|null=null,@Optional() @Inject(NegativeCombatScoreService) private readonly negativeCs:NegativeCombatScoreService|null=null,
    @Optional() @Inject(RankingCacheService) private readonly cache:RankingCacheService|null=null,
    @Optional() @Inject(RankingCacheWarmupService) private readonly warmup:RankingCacheWarmupService|null=null,
    @Optional() @Inject(NotificationsService) private readonly notifications:NotificationsService|null=null) {}
  onModuleInit() {
    if(this.queue)this.queue.registerStream('players-import',async(payload,{ip,execution})=>playersImportQueueSummary(await this.import(payload,ip,execution)),
      {recoveryVersion:recoveryVersion(),projectionFingerprint:importProjectionFingerprint()});
  }

  /** POST /ranking/inspect: configuration, the first gate, the envelope and the key answer at once; the rest waits in the shared queue. */
  async enqueue(body:unknown,ip:string,idempotencyKey?:string) {
    if(!this.privateKey||!this.queue)throw new ServiceUnavailableException('Import is not configured');
    let payload:Buffer,canonicalHash:string;
    try {
      payload=sealedFileBuffer(prepareJsonImportBytes('players',body,this.privateKey),SEALED_FILES.players);
      const accepted=await StreamedEnvelope.read(payload,'players');
      if(accepted.header.key_id!==IMPORT_KEY_ID)throw new BadRequestException('The file was sealed for another site key');
      canonicalHash=(await accepted.canonicalMetadata()).sha256;
    } catch(error) {
      if(error instanceof SealedFileError)throw new UploadViolation(error.message);
      throw error;
    }
    return this.queue.enqueue('players-import',payload,ip,idempotencyKey,canonicalHash);
  }

  /** The queued work (also callable directly). */
  async import(body:unknown,ip='',execution?:JobExecution):Promise<InspectImportResult> {
    if(!this.privateKey)throw new ServiceUnavailableException('Import is not configured');
    const catalog=loadScoringCatalog();
    let acceptedEnvelope:StreamedEnvelope;
    try {
      acceptedEnvelope=await StreamedEnvelope.read(prepareJsonImportBytes('players',body,this.privateKey),'players');
      if(acceptedEnvelope.header.key_id!==IMPORT_KEY_ID)throw new BadRequestException('The file was sealed for another site key');
    } catch(error) {
      if(error instanceof SealedFileError)throw new UploadViolation(error.message);
      throw error;
    }
    let authenticated=false;
    try {
      return await withAuthenticatedEnvelopeStream({...acceptedEnvelope.header,ciphertext:()=>acceptedEnvelope.ciphertext()},this.privateKey,MAX_PLAYERS_PLAINTEXT_BYTES,async read=>{
        authenticated=true;
        return this.importAuthenticated(read,acceptedEnvelope,catalog,ip,execution);
      });
    } catch(error) {
      // A storage/scoring failure after the authentication gate must remain
      // retryable; it must never become a permanent damaged-file rejection.
      if(!authenticated&&!(error instanceof BinaryPayloadReadError))throw new UploadViolation('The file is damaged or was changed after export');
      throw error;
    }
  }

  private async importAuthenticated(read:()=>AsyncIterable<Uint8Array>,acceptedEnvelope:unknown,
    catalog:ReturnType<typeof loadScoringCatalog>,ip:string,execution?:JobExecution):Promise<InspectImportResult> {
    let bundle:z.infer<typeof bundleHeaderSchema>,playerCount=0;
    try {
      const metadata:Record<string,unknown>={};
      // Finish syntax, UTF-8, depth and size validation before any source write.
      // Header fields may follow the large array in an otherwise valid export.
      for await(const event of jsonRecordStream(read(),'players',streamLimits)) {
        if(event.kind==='field')metadata[event.key]=event.value;
        else if(event.kind==='arrayEnd')playerCount=event.count;
      }
      const parsed=bundleHeaderSchema.safeParse(metadata);
      if(!parsed.success||(!playerCount&&!parsed.data.owner))throw new SealedFileError('Invalid players data');
      bundle=parsed.data;
    } catch(error) {
      if(error instanceof BinaryPayloadReadError)throw error;
      throw new UploadViolation(error instanceof SealedFileError?error.message:'Invalid or oversized players data');
    }
    const outdated=outdatedCaptureApp(bundle.export_metadata.exporter_version);
    if(outdated)throw new BadRequestException(`The capture app is older than ${outdated}: update it and export again`);
    const owner=bundle.owner;
    if(owner&&((bundle.observer.uid!==null&&owner.uid!==bundle.observer.uid)||(bundle.observer.role_id!==null&&owner.role_id!==bundle.observer.role_id)))
      throw new UploadViolation('Owner does not match the scan observer');
    const distribution=testCaptureDistribution(bundle.export_metadata.scan);
    const observationsOnly=!!distribution&&['korea-dev','taiwan-dev'].includes(canonicalTestDistribution(distribution));
    const pioneer=isPioneerCapture(bundle.export_metadata.scan);
    if(pioneer&&!this.pioneer)throw new ServiceUnavailableException('Pioneer storage is not configured');
    if(!observationsOnly&&(isBlockedCaptureClient(bundle.export_metadata.scan)||(!pioneer&&!canPublishGearCapture(bundle.export_metadata.scan))))throw captureAdmissionError(bundle.export_metadata.scan);
    const negative:NegativeCombatScoreObservation[]=owner?[{uid:owner.uid,cs:owner.cs,
      scan:captureObservationScan(bundle.export_metadata.scan),capturedAt:owner.captured_at}]:[];
    const observations:TestAccountObservation[]=owner?[{uid:owner.uid,roleId:owner.role_id,nickname:owner.name,
      scan:captureObservationScan(bundle.export_metadata.scan),capturedAt:owner.captured_at}]:[];
    const marks:InspectImportPlayer[]=[];
    let profileCount=owner?1:0,firstRawUid:string|undefined,observerName:string|null=null,foundObserver=false,observationBytes=0;
    // Reproduce JSON.stringify of the previous parsed bundle, including header
    // normalization, optional owner and passthrough fields, without assembling players.
    const canonical=Object.entries(bundleObjectSchema.parse({...bundle,players:[]})).filter(([,value])=>value!==undefined);
    const arrayIndex=canonical.findIndex(([key])=>key==='players');
    const field=([key,value]:[string,unknown])=>JSON.stringify(key)+':'+JSON.stringify(value);
    const before=canonical.slice(0,arrayIndex).map(field).join(','),after=canonical.slice(arrayIndex+1).map(field).join(',');
    const hash=createHash('sha256').update('{'+(before?before+',':'')+'"players":[');
    let index=0;
    for await(const raw of readProfiles(read)) {
      hash.update((index++?',':'')+JSON.stringify(raw));
      const rawUid=(raw as {uid?:unknown}|null)?.uid;
      if(firstRawUid===undefined&&typeof rawUid==='string')firstRawUid=rawUid.length<=32?rawUid:'';
      // Check every source before the first write: a bundle can contain earlier capture sessions.
      const scan=(raw as {scan?:unknown}|null)?.scan;
      if(pioneer&&scan===undefined)throw new BadRequestException('Each Pioneer player needs its source scan');
      if(scan!==undefined) {
        const parsed=CaptureSessionSchema.safeParse(scan);
        if(!parsed.success)throw new UploadViolation('Invalid source scan');
        if(observationsOnly) {
          const own=testCaptureDistribution(parsed.data);
          if(!own||canonicalTestDistribution(own)!==canonicalTestDistribution(distribution!))throw new BadRequestException('Mixed test-client sources');
        } else if(isBlockedCaptureClient(parsed.data)||isPioneerCapture(parsed.data)!==pioneer||(!pioneer&&!canPublishGearCapture(parsed.data)))throw captureAdmissionError(parsed.data,pioneer);
      }
      const parsed=playerSchema.safeParse(raw);
      if(!owner||!parsed.success||(parsed.data.uid!==owner.uid&&parsed.data.role_id!==owner.role_id))profileCount++;
      if(parsed.success) {
        const player=parsed.data,source=captureObservationScan(player.scan??bundle.export_metadata.scan);
        if(!foundObserver&&player.uid===bundle.observer.uid){observerName=player.name;foundObserver=true;}
        negative.push({uid:player.uid,cs:player.cs,scan:source,capturedAt:player.profile_captured_at,lastSeenAt:player.last_seen_at});
        const observation={uid:player.uid,roleId:player.role_id,nickname:player.name,scan:source,
          firstSeenAt:typeof player.first_seen_at==='string'?player.first_seen_at:null,lastSeenAt:player.last_seen_at,capturedAt:player.profile_captured_at};
        observationBytes+=Buffer.byteLength(JSON.stringify(observation),'utf8');
        if(observationBytes>8*1024*1024)throw new UploadViolation('Player observation metadata exceeds limit');
        observations.push(observation);
      }
      if(observationsOnly) {
        const valid=parsed.success&&!!parsed.data.uid&&/^\d{6,24}$/.test(parsed.data.uid)&&!!testObservationInterval({uid:parsed.data.uid,
          firstSeenAt:typeof parsed.data.first_seen_at==='string'?parsed.data.first_seen_at:null,lastSeenAt:parsed.data.last_seen_at,
          capturedAt:parsed.data.profile_captured_at,scan:captureObservationScan(parsed.data.scan??bundle.export_metadata.scan)},new Date());
        marks.push({uid:parsed.success?parsed.data.uid:null,name:parsed.success?parsed.data.name:null,gear:0,status:valid?'observed':'rejected'});
      }
    }
    const fileHash=hash.update(']'+(after?','+after:'')+'}').digest('hex');
    await execution?.setTotal(observationsOnly?playerCount+(owner?1:0):profileCount);
    await this.notifications?.acceptedImport('players',acceptedEnvelope,{uid:owner?.uid??bundle.observer.uid,
      nickname:owner?owner.name:observerName},execution?.unit('archive',fileHash));
    await this.negativeCs?.observe(negative,{kind:'players',fileHash,jobUnit:execution?.unit('negative-cs',fileHash)});
    if(observationsOnly&&(!this.testAccounts||this.testAccounts.available===false))throw new ServiceUnavailableException('Test participation storage is not configured');
    if(!observationsOnly&&(!this.store||!catalog))throw new ServiceUnavailableException('Player storage needs Postgres and the generated build catalog');
    // An exact owner/profile observation must not be widened by its duplicate observer scan boundaries.
    if(!observations.some(row=>row.uid===bundle.observer.uid&&testObservationInterval(row,new Date())))
      observations.unshift({uid:bundle.observer.uid,roleId:bundle.observer.role_id,scan:captureObservationScan(bundle.export_metadata.scan)});
    const observed=await this.testAccounts?.observe(observations,{kind:'players',fileHash,jobUnit:execution?.unit('test-accounts',fileHash)});
    if(observationsOnly) {
      const players=marks;
      if(owner)players.push({uid:owner.uid,name:owner.name,gear:0,status:'observed'});
      if(execution)for(const [index,player] of players.entries()) {
        await execution.record(execution.unit(`marks:${index}`,createHash('sha256').update(JSON.stringify(player)).digest('hex'),true),player);
      }
      return {collectorUid:bundle.observer.uid&&/^\d{6,24}$/.test(bundle.observer.uid)?bundle.observer.uid:undefined,
        files:players.length,stored:0,duplicates:0,rejected:players.filter(row=>row.status==='rejected').length,
        region:canonicalTestDistribution(distribution!)==='korea-dev'?'KR DEV':'TW DEV',server:null,players,observationsOnly:true,observed:observed??0};
    }
    // Prefer the owner's equipped records to a second inspected copy of the same UID or RoleID.
    const firstUid=owner?.uid??bundle.observer.uid??firstRawUid;
    const {server,regionCode}=resolvePlayerServer({
      uid:firstUid,
      serverId:bundle.observer.server_id??null,
    });
    const resolvedRegion=pioneer?'PIONEER':(regionCode??server?.regionCode??null);
    const result:InspectImportResult={
      collectorUid:bundle.observer.uid&&/^\d{6,24}$/.test(bundle.observer.uid)?bundle.observer.uid:undefined,
      files:profileCount,
      stored:0,
      duplicates:0,
      rejected:0,
      region:resolvedRegion,
      server:server?.name??null,
      players:[],
    };
    const ipHash=hashIp(ip);
    async function* profiles() {
      let position=0;
      for await(const raw of readProfiles(read)) {
        const parsed=playerSchema.safeParse(raw);
        if(!owner||!parsed.success||(parsed.data.uid!==owner.uid&&parsed.data.role_id!==owner.role_id))
          yield [position++,{raw,owner:false}] as const;
      }
      if(owner)yield [position,{raw:owner,owner:true}] as const;
    }
    for await(const [index,entry] of profiles()) {
      try {
        const raw=entry.raw;
        if(entry.owner&&owner) {
          const {snapshot}=snapshotFromInspect({version:1,observer:bundle.observer,player:{...owner,properties:{},last_seen_at:owner.captured_at,profile_captured_at:owner.captured_at}},catalog!);
          const mapped=captureGearSnapshot(owner.gear,catalog!);snapshot.source='self';snapshot.gear=mapped.gear;
          if(owner.account){
            snapshot.player.account=owner.account;
            if(typeof owner.account.totalRecharge==='number')snapshot.player.totalRecharge=owner.account.totalRecharge;
          }
          if(mapped.unresolved.length)this.logger.warn(`owner: unresolved ${mapped.unresolved.slice(0,5).join(', ')}`);
          const fileSha256=createHash('sha256').update(JSON.stringify({observer:bundle.observer,owner})).digest('hex');
          const jobUnit=execution?.unit(`profile:${index}`,fileSha256,true);
          const stored=pioneer?await this.pioneer!.store(snapshot,{scan:bundle.export_metadata.scan!,collectorUid:owner.uid,fileHash:fileSha256,ipHash},jobUnit)
            :await this.store!.store(snapshot,{kind:'inspect',fileSha256,exporterName:bundle.export_metadata.exporter_name,exporterVersion:bundle.export_metadata.exporter_version,ipHash},{jobUnit});
          const status=stored.duplicate?'repeated':'new';
          if(stored.duplicate)result.duplicates++;else result.stored++;
          result.players.push({uid:owner.uid,name:owner.name,gear:snapshot.gear.length,status});
          continue;
        }
        const player=playerSchema.parse(raw);
        const payload={version:1,observer:bundle.observer,server_utc_offset_minutes:bundle.server_utc_offset_minutes,player} as unknown as InspectPayload;
        const {snapshot,unresolved}=snapshotFromInspect(payload,catalog!);
        if(unresolved.length)this.logger.warn(`player ${index}: unresolved ${unresolved.slice(0,5).join(', ')}`);
        // One fingerprint per player profile: re-uploading the same bundle stores nothing new.
        const fileSha256=createHash('sha256').update(JSON.stringify({observer:bundle.observer,player})).digest('hex');
        const jobUnit=execution?.unit(`profile:${index}`,fileSha256,true);
        const stored=pioneer
          ?await this.pioneer!.store(snapshot,{scan:player.scan??bundle.export_metadata.scan!,collectorUid:bundle.observer.uid,fileHash:fileSha256,ipHash},jobUnit)
          :await this.store!.store(snapshot,{kind:'inspect',fileSha256,
            exporterName:bundle.export_metadata.exporter_name,exporterVersion:bundle.export_metadata.exporter_version,ipHash},{jobUnit});
        const status=stored.duplicate?'repeated':'new';
        if(stored.duplicate)result.duplicates++;else result.stored++;
        result.players.push({uid:player.uid,name:player.name,gear:snapshot.gear?.length??0,status});
      } catch(error) {
        // A timeout, DB disconnect, OOM/crash or scoring bug is NOT bad player
        // data. Abort this attempt so the durable file/receipts can be replayed.
        if(!invalidPlayer(error))throw error;
        result.rejected++;
        const rawAny=entry.raw as Record<string,unknown>|null;
        const fallbackName=typeof rawAny?.name==='string'?rawAny.name.slice(0,64):(entry.owner?owner?.name??null:null);
        const fallbackUid=typeof rawAny?.uid==='string'&&rawAny.uid.length<=32?rawAny.uid:(entry.owner?owner?.uid??null:null);
        result.players.push({uid:fallbackUid,name:fallbackName,gear:0,status:'rejected'});
        if(execution)await execution.record(execution.unit(`invalid:${index}`,
          createHash('sha256').update(JSON.stringify(entry.raw)).digest('hex'),true),{rejected:true});
        this.logger.warn(`player ${index}: rejected (${error instanceof Error?error.name:'storage error'})`);
      }
    }
    if(!pioneer) {
      this.pioneer?.invalidateGlobal();
      if(result.stored > 0) {
        await this.cache?.bumpRevision();
      }
    }
    return result;
  }
}

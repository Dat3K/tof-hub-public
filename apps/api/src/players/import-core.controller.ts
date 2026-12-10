import {BadRequestException,Body,Controller,ForbiddenException,Header,Headers,HttpCode,Inject,Logger,Optional,Post,ServiceUnavailableException} from '@nestjs/common';
import {Prisma,type PrismaClient} from '@prisma/client';
import {PRISMA} from '../database/database.module';
import {JobLeaseLostError,JobUnitMismatchError,type JobUnit} from '../database/job-unit';
import {checkAdminKey} from '../security/admin-key';
import {ComputeLimiter} from '../ranking/compute/compute-limiter';
import {IMPORT_CORE_PROTOCOL,ImportCommitRequestSchema,ImportReadSchema,ImportResultSchema,ImportStateRequestSchema,
  importCoreJson,type ImportCommitRequest} from './import-core-contract';
import {PlayerCoreWriter,PlayerStateReader} from './prisma-player-import';
import {PlayerImportConflict} from './player-import-plan';
import {importProjectionFingerprint} from './source-import';

/** Existing API process, private ingress only. No scoring inside its transactions. */
@Controller('internal/import-core')
export class ImportCoreController {
  private readonly limiter=new ComputeLimiter(2);
  private readonly logger=new Logger('ImportCore');
  private readonly fingerprint=process.env.IMPORT_CORE_SERVER_ENABLED==='true'?importProjectionFingerprint():undefined;
  constructor(@Optional() @Inject(PRISMA) private readonly db:PrismaClient|null) {}
  private authorize(key?:string) {
    const secret=process.env.IMPORT_CORE_SECRET;
    if(process.env.IMPORT_CORE_SERVER_ENABLED!=='true'||process.env.DATABASE_ROLE==='subscriber'||!secret||secret.length<32||!checkAdminKey(key,secret))throw new ForbiddenException();
    if(!this.db)throw new ServiceUnavailableException('Import Core is not configured');
  }
  private async context(request:{release:string;fingerprint:string;deadline:number;unit:JobUnit}) {
    if(request.release!==process.env.APP_RELEASE||request.fingerprint!==this.fingerprint||request.unit.projectionFingerprint!==request.fingerprint)
      throw new ServiceUnavailableException('Import Core release or scoring contract differs');
    if(request.deadline<=Date.now()||request.deadline>Date.now()+65_000)throw new ServiceUnavailableException('Import Core deadline expired');
    const rows=await this.db!.$queryRaw<{kind:string}[]>`SELECT kind FROM queue_jobs WHERE id=${request.unit.lease.jobId}
      AND state='processing' AND worker_id=${request.unit.lease.workerId} AND lease_version=${request.unit.lease.version}
      AND lease_until>clock_timestamp() AND projection_fingerprint=${request.fingerprint}`;
    if(!rows.length)throw new JobLeaseLostError();
    const kind=rows[0].kind;
    if(kind==='players-import'?!/^profile:\d+$/.test(request.unit.key)||request.unit.advance!==true
      :kind!=='build-import'||request.unit.key!=='profile'||!!request.unit.advance)throw new JobUnitMismatchError();
    return kind;
  }
  private async run(work:()=>Promise<object>) {
    return this.limiter.run(async()=>{
      try {return JSON.parse(importCoreJson({protocol:IMPORT_CORE_PROTOCOL,...await work()}));}
      catch(error) {
        if(error instanceof PlayerImportConflict||error instanceof Prisma.PrismaClientKnownRequestError&&
          (['P2034','P2002'].includes(error.code)||error.code==='P2010'&&['40P01','40001'].includes(String(error.meta?.code))))return {protocol:IMPORT_CORE_PROTOCOL,status:'conflict'};
        if(error instanceof JobLeaseLostError)return {protocol:IMPORT_CORE_PROTOCOL,status:'lease-lost'};
        if(error instanceof JobUnitMismatchError)return {protocol:IMPORT_CORE_PROTOCOL,status:'unit-mismatch'};
        this.logger.warn(`Import Core deferred (${error instanceof Error?error.name:'Error'})`);
        throw new ServiceUnavailableException('Import Core is temporarily unavailable');
      }
    });
  }
  @Post('state') @HttpCode(200) @Header('Cache-Control','no-store')
  state(@Body() body:unknown,@Headers('x-tof-import-key') key?:string) {
    this.authorize(key);const parsed=ImportStateRequestSchema.safeParse(body);
    if(!parsed.success)throw new BadRequestException('Invalid Import Core state request');
    const request=parsed.data;
    return this.run(async()=>{
      await this.context(request);
      const receipt=await this.db!.queueJobUnit.findUnique({where:{jobId_key:{jobId:request.unit.lease.jobId,key:request.unit.key}}});
      if(receipt){if(receipt.inputHash!==request.unit.inputHash)throw new JobUnitMismatchError();return {status:'replayed',result:ImportResultSchema.parse(receipt.result)};}
      const read=await new PlayerStateReader(this.db!,true).read(request.identity,request.upload);
      return {status:'read',read:ImportReadSchema.parse(read)};
    });
  }
  @Post('commit') @HttpCode(200) @Header('Cache-Control','no-store')
  commit(@Body() body:unknown,@Headers('x-tof-import-key') key?:string) {
    this.authorize(key);const parsed=ImportCommitRequestSchema.safeParse(body);
    if(!parsed.success)throw new BadRequestException('Invalid Import Core commit request');
    const request=parsed.data;
    return this.run(async()=>{
      const kind=await this.context(request);
      const result=await new PlayerCoreWriter(this.db!,request.fingerprint).commit(request.identity,request.read,request.actions,request.result,request.unit,
        tx=>validateImportPlanOwnership(tx,request,kind));
      return {status:'committed',result:ImportResultSchema.parse(result)};
    });
  }
}

/** Validate every referenced ID before replay. Run after the player version lock,
 * inside the same fenced transaction; an old receipt bypasses the new plan. */
export async function validateImportPlanOwnership(tx:Prisma.TransactionClient,request:ImportCommitRequest,kind:string) {
  const created=request.actions.filter(action=>action.method==='createPlayer');
  const owner=request.read.state.player?.id??created[0]?.args[1]?.id;
  const fail=()=>{throw new JobUnitMismatchError();};
  if(!owner||created.length>(request.read.state.player?0:1)||request.result.playerId!==owner)fail();
  const pieces=new Set<string>(),newPieces=new Set<string>(),uploads=new Set<string>(),builds=new Set<string>();
  // Repaired snapshots keep the original upload. Resolve only deduplicated file
  // references explicitly present in this plan, and bind every one to its owner.
  for(const action of request.actions)if(action.method==='createUpload'&&!action.args[1]?.id) {
    const row=await tx.upload.findUnique({where:{kind_fileSha256:{kind:action.args[0].kind,fileSha256:action.args[0].fileSha256}},select:{id:true,playerId:true}});
    if(!row||row.playerId!==owner)fail();else uploads.add(row.id);
  }
  const existingBuildIds=[...new Set([request.result.buildId,...request.actions.flatMap(action=>action.method==='savePlayerScores'?[action.args[2]]:[])])]
    .filter((id):id is string=>!!id);
  if(existingBuildIds.length)for(const row of await tx.build.findMany({where:{id:{in:existingBuildIds}},select:{id:true,playerId:true,uploadId:true}})) {
    if(row.playerId!==owner||!row.uploadId||!uploads.has(row.uploadId))fail();else builds.add(row.id);
  }
  const player=(value:string)=>{if(value!==owner)fail();};
  const upload=(value:string|null)=>{if(value&&!uploads.has(value))fail();};
  for(const action of request.actions) {
    switch(action.method) {
      case 'createPlayer':if(action.args[1]?.id!==owner||action.expectedId!==owner||
        request.identity.uid&&action.args[0].uid!==request.identity.uid||request.identity.roleId&&action.args[0].roleId!==request.identity.roleId)fail();break;
      case 'updatePlayer':case 'touchName':player(action.args[0]);break;
      case 'createUpload': {
        player(action.args[0].playerId);
        if(kind==='players-import'?action.args[0].kind!=='inspect':!['build','build-mmo'].includes(action.args[0].kind))fail();
        const id=action.args[1]?.id;if(id){if(action.expectedId!==id)fail();uploads.add(id);}else if(action.expectedId!==null)fail();break;
      }
      case 'upsertGear':player(action.args[0].playerId);upload(action.args[1]);if(!action.args[2]||action.expectedId!==action.args[2].id)fail();else newPieces.add(action.args[2].id);break;
      case 'updateGear':pieces.add(action.args[0]);break;
      case 'absorbGear':pieces.add(action.args[0]);action.args[1].forEach(id=>pieces.add(id));break;
      case 'deleteGear':action.args[0].forEach(id=>pieces.add(id));break;
      case 'replaceEquipped':player(action.args[0]);action.args[2].forEach(id=>pieces.add(id));break;
      case 'createBuild':player(action.args[0].playerId);upload(action.args[0].uploadId);action.args[0].gear.forEach(row=>pieces.add(row.gearId));
        if(!action.args[1]||action.expectedId!==action.args[1].id)fail();else builds.add(action.args[1].id);break;
      case 'savePlayerScores':player(action.args[0]);if(action.args[2]&&!builds.has(action.args[2]))fail();
        action.args[3].forEach(row=>row.gearIds?.forEach(id=>pieces.add(id)));break;
    }
  }
  // Assigned upsert IDs may name either existing pieces or new ones. Existing
  // collisions with another player's piece must be refused, including primary IDs.
  const ids=[...new Set([...pieces,...newPieces])];
  const existing=ids.length?await tx.gearItem.findMany({where:{id:{in:ids}},select:{id:true,playerId:true}}):[];
  for(const row of existing)if(row.playerId!==owner)fail();
  const known=new Set(existing.map(row=>row.id));
  for(const id of pieces)if(!known.has(id)&&!newPieces.has(id))fail();
  if(request.result.buildId&&!builds.has(request.result.buildId))fail();
}

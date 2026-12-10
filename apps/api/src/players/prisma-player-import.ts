import {randomUUID} from 'node:crypto';
import {Prisma,type PrismaClient} from '@prisma/client';
import {ServiceUnavailableException} from '@nestjs/common';
import {withJobUnit,type JobUnit} from '../database/job-unit';
import {PrismaPlayerStoreRepository} from './prisma-player-store.repository';
import {applyPlayerImportPlan,PlayerImportConflict,PlayerImportPlan,type PlayerImportAction,type PlayerImportExecutor,type PlayerImportState} from './player-import-plan';
import type {PlayerStoreRepository,StoredPlayer,UploadWrite} from './player-store.repository';
import {PlayerStoreService} from './player-store.service';
import type {ScoringCatalog} from './scoring-catalog';
import {retainProjectionRequirement,saveSourceAttribution} from './source-import';
import {JobUnitMismatchError} from '../database/job-unit';

export type ImportIdentity={uid?:string;roleId?:string};
type Identity=ImportIdentity;
export type ImportVersion={playerId:string;epoch:string;sourceRevision:bigint;projectionRevision:bigint};
type Version=ImportVersion;
export type ImportReadState={state:PlayerImportState;version:Version|null};
type ReadState=ImportReadState;
export type ImportFence={state:{player:{id:string}|null};version:Version|null};
export interface PlayerImportTransport {
  read(identity:Identity,upload:Omit<UploadWrite,'playerId'>|undefined,unit:JobUnit):Promise<{read:ReadState}|{replayed:unknown}>;
  commit<T>(identity:Identity,read:ImportFence,actions:readonly PlayerImportAction[],result:T,unit:JobUnit):Promise<T>;
}

/** Drop persistence-only fields (notably Prisma Decimal) before the pure plan clones its input. */
function playerFields(row:StoredPlayer):StoredPlayer {
  const {id,uid,roleId,nickname,serverId,region,level,crew,titleId,avatarId,avatarFrameId,combatScore,maxCombatScore,totalRecharge,
    maxCombatScoreAt,selfCaptureAt,firstSeenAt,lastSeenAt,accountStats,accountStatsAt}=row;
  return {id,uid,roleId,nickname,serverId,region,level,crew,titleId,avatarId,avatarFrameId,combatScore,maxCombatScore,totalRecharge,
    maxCombatScoreAt,selfCaptureAt,firstSeenAt,lastSeenAt,accountStats,accountStatsAt};
}

/** A short repeatable-read transaction copies only one player's planning dependencies. */
export class PlayerStateReader {
  constructor(private readonly client:PrismaClient,private readonly sourceOnly=false) {}
  read(identity:Identity,upload:Omit<UploadWrite,'playerId'>|undefined):Promise<ReadState> {
    return this.client.$transaction(async tx=>{
      const repository=new PrismaPlayerStoreRepository(tx),player=await repository.findPlayer(identity);
      const uploadRow=upload?await tx.upload.findUnique({where:{kind_fileSha256:{kind:upload.kind,fileSha256:upload.fileSha256}},
        select:{kind:true,fileSha256:true,id:true,builds:{select:{id:true},take:1}}}):null;
      const existingUpload=uploadRow?{kind:uploadRow.kind,fileSha256:uploadRow.fileSha256,id:uploadRow.id,buildId:uploadRow.builds[0]?.id??null}:null;
      if(!player)return {state:{player:null,gear:[],gearScores:[],currentBuildGearIds:[],scoredGearIds:[],upload:existingUpload},version:null};
      const [gear,gearScores,currentBuildGearIds,scoredGearIds,version,currentBuild]=await Promise.all([
        repository.listGear(player.id),this.sourceOnly?Promise.resolve([]):repository.listGearScores(player.id),repository.listCurrentBuildGearIds(player.id),
        this.sourceOnly?Promise.resolve([]):repository.listScoredGearIds(player.id),tx.playerImportVersion.findUnique({where:{playerId:player.id}}),
        tx.build.findFirst({where:{playerId:player.id,isCurrent:true},select:{capturedAt:true}}),
      ]);
      if(!version)throw new Error('Player import version is missing');
      return {state:{player:playerFields(player),gear,gearScores,currentBuildGearIds,currentBuildAt:currentBuild?.capturedAt??null,scoredGearIds,upload:existingUpload},version};
    },{isolationLevel:Prisma.TransactionIsolationLevel.RepeatableRead,timeout:15_000,maxWait:15_000});
  }
}

/** The sole commit boundary for a computed import plan; it performs no scoring. */
export class PlayerCoreWriter {
  constructor(private readonly client:PrismaClient,private readonly sourceFingerprint?:string) {}
  commit<T>(identity:Identity,read:ImportFence,actions:readonly PlayerImportAction[],result:T,unit?:JobUnit,
    validate?:(tx:Prisma.TransactionClient)=>Promise<void>):Promise<T> {
    if(this.sourceFingerprint&&unit?.projectionFingerprint!==this.sourceFingerprint)throw new JobUnitMismatchError();
    return this.client.$transaction(tx=>withJobUnit(tx,unit,async()=>{
      // Receipt replay comes first: a lost commit acknowledgement must return the original result.
      const {state,version}=read;
      if(version) {
        const rows=await tx.$queryRaw<Version[]>`SELECT player_id AS "playerId",epoch,
          source_revision AS "sourceRevision",projection_revision AS "projectionRevision"
          FROM player_import_versions WHERE player_id=${version.playerId} FOR UPDATE`;
        const current=rows[0];
        if(!current||current.epoch!==version.epoch||current.sourceRevision!==version.sourceRevision||
          (!this.sourceFingerprint&&current.projectionRevision!==version.projectionRevision))throw new PlayerImportConflict();
      }
      const repository=new PrismaPlayerStoreRepository(tx,true);
      const currentPlayer=await repository.findPlayer(identity);
      if((currentPlayer?.id??null)!==(state.player?.id??null))throw new PlayerImportConflict();
      await validate?.(tx);
      if(this.sourceFingerprint) {
        for(const action of actions) {
          if(action.method==='saveGearScores')continue;
          if(action.method==='savePlayerScores')await saveSourceAttribution(tx,action.args[0],action.args[2],action.args[3]);
          else await applyPlayerImportPlan(repository,[action]);
        }
        const stored=await repository.findPlayer(identity);
        if(!stored||!unit)throw new JobUnitMismatchError();
        await retainProjectionRequirement(tx,unit,stored.id);
        // Source-only gear changes can skip updatePlayer and legacy score writes.
        // Publish one authoritative cache revision with every committed source unit.
        await repository.bumpRankingRevision();
      } else await applyPlayerImportPlan(repository,actions);
      await repository.flushRankingRevision();
      return result;
    }),{timeout:30_000,maxWait:30_000});
  }
}

export class PrismaPlayerImportCoordinator implements PlayerImportExecutor {
  private readonly reader:PlayerStateReader;
  private readonly writer:PlayerCoreWriter;
  constructor(client:PrismaClient,private readonly source?:{catalog:ScoringCatalog;fingerprint:string},
    private readonly transport?:PlayerImportTransport) {
    this.reader=new PlayerStateReader(client,!!source);this.writer=new PlayerCoreWriter(client,source?.fingerprint);
  }
  async execute<T>(identity:Identity,upload:Omit<UploadWrite,'playerId'>|undefined,
    work:(repository:PlayerStoreRepository)=>Promise<T>,unit?:JobUnit):Promise<T> {
    for(let attempt=0;attempt<3;attempt++) {
      try {
        if(this.transport&&!unit)throw new JobUnitMismatchError();
        const remote=this.transport?await this.transport.read(identity,upload,unit!):null;
        if(remote&&'replayed' in remote)return remote.replayed as T;
        const read=remote&&'read' in remote?remote.read:await this.reader.read(identity,upload);
        const plan=new PlayerImportPlan(read.state,randomUUID);
        if(this.source&&read.state.player) {
          // Retention/backpack decisions use a fresh pure rescore of source gear,
          // never legacy score rows. This happens after the read transaction.
          await new PlayerStoreService(plan,this.source.catalog).rescoreAll();
          plan.actions.length=0;
        }
        const result=await work(plan); // All scoring/selection happens after the reader's transaction closed.
        return this.transport?await this.transport.commit(identity,read,plan.actions,result,unit!)
          :await this.writer.commit(identity,read,plan.actions,result,unit);
      } catch(error) {
        // Legacy SQL may lock a child before its version trigger; a deadlock/unique race is a replan, never a partial commit.
        const retry=error instanceof PlayerImportConflict||error instanceof Prisma.PrismaClientKnownRequestError&&
          (error.code==='P2034'||error.code==='P2002'||error.code==='P2010'&&['40P01','40001'].includes(String(error.meta?.code)));
        if(!retry)throw error;
      }
    }
    throw new ServiceUnavailableException('Player changed during import; retry the durable unit');
  }
}

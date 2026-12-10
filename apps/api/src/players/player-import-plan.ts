import {withBestTracks} from '../ranking/best-tracks';
import {compareGearOrder,gearObservation} from './gear-observation';
import type {PlayerFields,PlayerStoreRepository,StoredGear,StoredPlayer,TrackScore,UploadWrite} from './player-store.repository';
import type {JobUnit} from '../database/job-unit';

export interface PlayerImportExecutor {
  execute<T>(identity:{uid?:string;roleId?:string},upload:Omit<UploadWrite,'playerId'>|undefined,
    work:(repository:PlayerStoreRepository)=>Promise<T>,unit?:JobUnit):Promise<T>;
}

type WriteMethod='createPlayer'|'updatePlayer'|'touchName'|'createUpload'|'upsertGear'|'replaceEquipped'|
  'saveGearScores'|'updateGear'|'absorbGear'|'deleteGear'|'createBuild'|'savePlayerScores';
export type PlayerImportAction={
  [M in WriteMethod]:{method:M;args:Parameters<PlayerStoreRepository[M]>;expectedId?:string|null}
}[WriteMethod];
export interface PlayerImportState {
  player:StoredPlayer|null;
  gear:StoredGear[];
  gearScores:{gearId:string;track:string;score:number}[];
  currentBuildGearIds:string[];
  currentBuildAt?:Date|null;
  scoredGearIds:string[];
  /** Only the upload being considered, not the player's full upload history. */
  upload:(Pick<UploadWrite,'kind'|'fileSha256'>&{id:string;buildId:string|null})|null;
}

/** No database, clock or random source: the caller supplies a consistent state and ID allocator. */
export class PlayerImportPlan implements PlayerStoreRepository {
  readonly actions:PlayerImportAction[]=[];
  private readonly state:PlayerImportState;
  constructor(state:PlayerImportState,private readonly allocateId:()=>string) {this.state=structuredClone(state);}
  private record<M extends WriteMethod>(method:M,args:Parameters<PlayerStoreRepository[M]>,expectedId?:string|null) {
    this.actions.push(structuredClone({method,args,...(expectedId!==undefined?{expectedId}:{})}) as PlayerImportAction);
  }
  private player(id:string) {
    if(this.state.player?.id!==id)throw new Error('Import plan accessed another player');
    return this.state.player;
  }
  private piece(id:string) {
    const gear=this.state.gear.find(row=>row.id===id);
    if(!gear)throw new Error('Import plan accessed an unknown piece');
    return gear;
  }
  async transaction<T>(work:(repository:PlayerStoreRepository)=>Promise<T>):Promise<T> {return work(this);}
  async findPlayer({uid,roleId}:{uid?:string;roleId?:string}) {
    const player=this.state.player;
    return player&&((uid&&player.uid===uid)||(roleId&&player.roleId===roleId))?structuredClone(player):null;
  }
  async createPlayer(fields:PlayerFields&{firstSeenAt:Date;lastSeenAt:Date}) {
    if(this.state.player)throw new Error('Import plan cannot create a second player');
    const id=this.allocateId();
    const player:StoredPlayer={id,uid:null,roleId:null,nickname:null,serverId:null,region:null,level:null,crew:null,titleId:null,
      avatarId:null,avatarFrameId:null,combatScore:null,maxCombatScore:null,totalRecharge:null,maxCombatScoreAt:null,
      selfCaptureAt:null,accountStats:null,accountStatsAt:null,...structuredClone(fields)};
    this.state.player=player;this.record('createPlayer',[fields,{id}],id);
    return structuredClone(player);
  }
  async updatePlayer(id:string,fields:PlayerFields) {
    Object.assign(this.player(id),structuredClone(fields));this.record('updatePlayer',[id,fields],id);
    return structuredClone(this.player(id));
  }
  async touchName(playerId:string,nickname:string,seenAt:Date) {
    this.player(playerId);this.record('touchName',[playerId,nickname,seenAt]);
  }
  async createUpload(upload:UploadWrite) {
    this.player(upload.playerId);
    const duplicate=this.state.upload?.kind===upload.kind&&this.state.upload.fileSha256===upload.fileSha256;
    const id=duplicate?null:this.allocateId();
    if(id)this.state.upload={kind:upload.kind,fileSha256:upload.fileSha256,id,buildId:null};
    this.record('createUpload',[upload,id?{id}:undefined],id);return id;
  }
  async findUploadBuild(upload:Pick<UploadWrite,'kind'|'fileSha256'>) {
    const row=this.state.upload;
    return row&&row.kind===upload.kind&&row.fileSha256===upload.fileSha256?{uploadId:row.id,buildId:row.buildId}:null;
  }
  async upsertGear(write:Parameters<PlayerStoreRepository['upsertGear']>[0],uploadId:string|null) {
    this.player(write.playerId);
    const existing=this.state.gear.find(row=>row.fingerprint===write.fingerprint);
    const id=existing?.id??this.allocateId();
    if(existing)Object.assign(existing,structuredClone(gearObservation(write,existing)));
    else this.state.gear.push({id,...structuredClone(gearObservation(write,null))});
    this.record('upsertGear',[write,uploadId,{id}],id);return structuredClone(this.piece(id));
  }
  async updateGear(id:string,fields:Parameters<PlayerStoreRepository['updateGear']>[1]) {
    Object.assign(this.piece(id),structuredClone(fields));this.record('updateGear',[id,fields],id);
    return structuredClone(this.piece(id));
  }
  async replaceEquipped(playerId:string,slots:string[],equippedIds:string[]) {
    this.player(playerId);
    for(const gear of this.state.gear)if(slots.includes(gear.slot)&&!equippedIds.includes(gear.id))gear.equipped=false;
    this.record('replaceEquipped',[playerId,slots,equippedIds]);
  }
  async listPlayers() {return this.state.player?[structuredClone(this.state.player)]:[];}
  async listGear(playerId:string) {this.player(playerId);return structuredClone(this.state.gear).sort(compareGearOrder);}
  async listEquipped(playerId:string) {return (await this.listGear(playerId)).filter(row=>row.equipped);}
  async listGearScores(playerId:string) {
    this.player(playerId);
    const gear=new Map(this.state.gear.map(row=>[row.id,row]));
    return structuredClone(this.state.gearScores).sort((a,b)=>compareGearOrder(gear.get(a.gearId)!,gear.get(b.gearId)!)||
      (a.track<b.track?-1:a.track>b.track?1:0));
  }
  async listCurrentBuildGearIds(playerId:string) {this.player(playerId);return [...this.state.currentBuildGearIds];}
  async listScoredGearIds(playerId:string) {this.player(playerId);return [...this.state.scoredGearIds];}
  async saveGearScores(gear:StoredGear,region:string|null,scores:TrackScore[]) {
    this.piece(gear.id);
    this.state.gearScores=this.state.gearScores.filter(row=>row.gearId!==gear.id);
    this.state.gearScores.push(...withBestTracks(scores).map(row=>({gearId:gear.id,track:row.track,score:row.score})));
    this.record('saveGearScores',[gear,region,scores]);
  }
  async absorbGear(survivorId:string,absorbed:string[]) {
    this.piece(survivorId);absorbed.forEach(id=>this.piece(id));
    this.state.currentBuildGearIds=this.state.currentBuildGearIds.map(id=>absorbed.includes(id)?survivorId:id);
    this.removeGear(absorbed);this.record('absorbGear',[survivorId,absorbed]);
  }
  private removeGear(ids:string[]) {
    this.state.gear=this.state.gear.filter(row=>!ids.includes(row.id));
    this.state.gearScores=this.state.gearScores.filter(row=>!ids.includes(row.gearId));
    this.state.currentBuildGearIds=this.state.currentBuildGearIds.filter(id=>!ids.includes(id));
  }
  async deleteGear(ids:string[]) {ids.forEach(id=>this.piece(id));this.removeGear(ids);this.record('deleteGear',[ids]);}
  async createBuild(build:Parameters<PlayerStoreRepository['createBuild']>[0]) {
    this.player(build.playerId);build.gear.forEach(row=>this.piece(row.gearId));
    const id=this.allocateId();
    if(!this.state.currentBuildAt||build.capturedAt>=this.state.currentBuildAt){
      this.state.currentBuildGearIds=build.gear.map(row=>row.gearId);this.state.currentBuildAt=build.capturedAt;
    }
    if(this.state.upload?.id===build.uploadId)this.state.upload.buildId=id;
    this.record('createBuild',[build,{id}],id);return id;
  }
  async savePlayerScores(playerId:string,region:string|null,buildId:string|null,scores:TrackScore[]) {
    this.player(playerId);this.state.scoredGearIds=[...new Set(withBestTracks(scores).flatMap(row=>row.gearIds??[]))];
    this.record('savePlayerScores',[playerId,region,buildId,scores]);
  }
}

export class PlayerImportConflict extends Error {
  constructor(){super('Player state changed while the import was being planned');}
}

/** Replay only typed repository operations; every generated ID must match the plan. */
export async function applyPlayerImportPlan(repository:PlayerStoreRepository,actions:readonly PlayerImportAction[]) {
  for(const action of actions) {
    const method=repository[action.method] as (...args:unknown[])=>Promise<unknown>;
    const result=await method.apply(repository,action.args);
    if('expectedId' in action) {
      const id=typeof result==='string'||result===null?result:(result as {id:string}).id;
      if(id!==action.expectedId)throw new PlayerImportConflict();
    }
  }
}

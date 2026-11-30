import {Inject,Injectable,Optional,ServiceUnavailableException,type OnModuleDestroy} from '@nestjs/common';
import type {Prisma} from '@prisma/client';
import {loadScoringCatalog} from '../../players/scoring-catalog';
import {projectionFingerprint} from './projection-config';
import {RANKING_READ_CONNECTION,type RankingReadConnection,type RankingSnapshotOptions} from './ranking-read-database';
import {ComputeVersionSchema,type ComputeVersion} from '../compute/compute-contract';

type Revision={generation:string|null;revision:bigint;coreRevision:string};
type Status={generation:string|null;fingerprint:string|null;rebuilding:boolean;pending:number;workerAlive:boolean;captureEnabled:boolean;updatedAt:Date|null};

@Injectable()
export class LocalRankingReadService implements OnModuleDestroy {
  readonly expectedFingerprint:string|null;
  constructor(@Optional() @Inject(RANKING_READ_CONNECTION) private readonly connection:RankingReadConnection|null=null) {
    const catalog=connection?loadScoringCatalog():null;
    this.expectedFingerprint=catalog?projectionFingerprint(catalog):null;
  }
  get enabled(){return this.connection!==null;}
  get prisma(){return this.connection?.prisma??null;}
  async snapshot<T>(work:(client:Prisma.TransactionClient)=>Promise<T>,options?:RankingSnapshotOptions):Promise<T> {
    if(!this.connection)throw new Error('Local ranking reads are not enabled');
    return this.connection.snapshot(async tx=>{
      const [row]=await tx.$queryRaw<Revision[]>`SELECT * FROM ranking_read.cache_revision`;
      if(!row?.generation)throw new ServiceUnavailableException({code:'RANKING_PREPARING',message:'Local ranking is being prepared'});
      return work(tx);
    },options);
  }
  async revision():Promise<string> {
    if(!this.connection)throw new Error('Local ranking reads are not enabled');
    const [row]=await this.connection.prisma.$queryRaw<Revision[]>`SELECT * FROM ranking_read.cache_revision`;
    if(!row?.generation)throw new ServiceUnavailableException({code:'RANKING_PREPARING',message:'Local ranking is being prepared'});
    if(!/^\d+$/.test(row.coreRevision))throw new Error('Invalid authoritative visibility revision');
    // A node-local generation and revision cannot collide with legacy cache
    // entries, another database's generation, or a prior scoring implementation.
    return `local:${row.generation}:${row.revision}:${row.coreRevision}`;
  }
  async status() {
    if(!this.connection)return {mode:'legacy' as const,state:'legacy' as const};
    const [row]=await this.connection.prisma.$queryRaw<Status[]>`SELECT * FROM ranking_read.projection_status`;
    const matching=!!row?.fingerprint&&row.fingerprint===this.expectedFingerprint;
    const state=!row?.generation?'unavailable':row.rebuilding?'building':!matching||!row.workerAlive||!row.captureEnabled?'stale':row.pending?'updating':'current';
    return {mode:'local' as const,state,workerAlive:row?.workerAlive??false,captureEnabled:row?.captureEnabled??false,
      pendingPlayers:row?.pending??0,updatedAt:row?.updatedAt?.toISOString()??null};
  }
  /** Private routing probe. Keep the existing public status response unchanged. */
  async readiness() {
    if(!this.connection)return {ready:false,reason:'LocalReadsDisabled' as const};
    return this.connection.snapshot(tx=>this.readinessIn(tx));
  }
  private async readinessIn(tx:Prisma.TransactionClient) {
    const [row]=await tx.$queryRaw<Status[]>`SELECT * FROM ranking_read.projection_status`;
    const [revision]=await tx.$queryRaw<Revision[]>`SELECT * FROM ranking_read.cache_revision`;
    const replica=process.env.DATABASE_ROLE==='subscriber'||process.env.RANKING_READ_SOURCE==='secondary';
    const contract=process.env.PROJECTION_REPLICA_CONTRACT;
    let sourceReady=!replica,sourceAgeSeconds:number|null=null;
    if(replica&&contract&&/^[a-f0-9]{64}$/.test(contract)) {
      const [source]=await tx.$queryRaw<{ready:boolean;contract:string;age_seconds:number}[]>`SELECT ready,contract,age_seconds FROM tof_replication.readiness()`;
      sourceAgeSeconds=source?.age_seconds??null;
      sourceReady=!!source?.ready&&source.contract===contract&&source.age_seconds>=-5&&source.age_seconds<=30;
    }
    const matching=!!row?.fingerprint&&row.fingerprint===this.expectedFingerprint;
    return {ready:!!revision?.generation&&matching&&!row?.rebuilding&&!!row?.workerAlive&&!!row?.captureEnabled&&sourceReady,
      generation:revision?.generation??null,fingerprint:row?.fingerprint??null,expectedFingerprint:this.expectedFingerprint,
      workerAlive:row?.workerAlive??false,captureEnabled:row?.captureEnabled??false,rebuilding:row?.rebuilding??false,
      pendingPlayers:row?.pending??0,sourceReady,sourceAgeSeconds};
  }
  /** Version and board are read from one repeatable-read snapshot, never before/after queries. */
  async versionedSnapshot<T>(work:(tx:Prisma.TransactionClient,version:ComputeVersion)=>Promise<T>,options?:RankingSnapshotOptions) {
    if(!this.connection)throw new ServiceUnavailableException('Local reads are required');
    return this.connection.snapshot(async tx=>{
      const ready=await this.readinessIn(tx);
      if(!ready.ready||(ready.pendingPlayers!==0&&!options?.allowUpdating))throw new ServiceUnavailableException({code:'COMPUTE_PREPARING',message:'Compute projection is not current'});
      const [row]=await tx.$queryRaw<Revision[]>`SELECT * FROM ranking_read.cache_revision`;
      const version=ComputeVersionSchema.parse({consumer:process.env.PROJECTION_CONSUMER_ID,release:process.env.APP_RELEASE,
        fingerprint:ready.fingerprint,generation:row?.generation,revision:String(row?.revision),coreRevision:row?.coreRevision,updating:ready.pendingPlayers>0});
      return work(tx,version);
    },options);
  }
  async onModuleDestroy(){await this.connection?.close();}
}

import {PrismaPg} from '@prisma/adapter-pg';
import {Prisma,PrismaClient} from '@prisma/client';
import {createPrismaPool} from '../../database/prisma-pool';

export type RankingSnapshotOptions={timeoutMs?:number;allowUpdating?:boolean};

export function rankingReadTimeouts() {
  const statementTimeoutMs=Number(process.env.RANKING_READ_TIMEOUT_MS??15_000);
  if(!Number.isInteger(statementTimeoutMs)||statementTimeoutMs<1_000||statementTimeoutMs>180_000) {
    throw new Error('RANKING_READ_TIMEOUT_MS must be an integer between 1000 and 180000');
  }
  return {statementTimeoutMs,transactionTimeoutMs:statementTimeoutMs+5_000};
}

/** Dedicated read-only client. Never pass this client to an import repository. */
export function createRankingReadDatabase(connectionString:string) {
  const {statementTimeoutMs,transactionTimeoutMs}=rankingReadTimeouts();
  const url=new URL(connectionString);
  const supplied=url.searchParams.get('options')??'';
  url.searchParams.set('options',`${supplied} -c search_path=ranking_read,public -c default_transaction_read_only=on`.trim());
  const pool=createPrismaPool(url.toString(),{max:4,connectionTimeoutMillis:5_000,statement_timeout:statementTimeoutMs});
  const prisma=new PrismaClient({adapter:new PrismaPg(pool,{schema:'ranking_read'})});
  pool.on('error',()=>console.error('Local ranking read connection failed'));
  return {prisma,
    snapshot:<T>(work:(client:Prisma.TransactionClient)=>Promise<T>,options?:RankingSnapshotOptions)=>{
      const timeout=options?.timeoutMs??transactionTimeoutMs;
      if(!Number.isInteger(timeout)||timeout<100||timeout>185_000)throw new Error('Invalid ranking transaction deadline');
      return prisma.$transaction(async tx=>{
        // Bound server-side SQL as well as Prisma's transaction timer. This also
        // applies to compute clients that disconnect before receiving a result.
        if(options?.timeoutMs!==undefined)await tx.$queryRaw`SELECT set_config('statement_timeout',${String(Math.max(50,timeout-50))},true)`;
        return work(tx);
      },{isolationLevel:Prisma.TransactionIsolationLevel.RepeatableRead,timeout,maxWait:Math.min(5_000,timeout)});
    },
    close:async()=>{await prisma.$disconnect();await pool.end();}};
}

export type RankingReadConnection=ReturnType<typeof createRankingReadDatabase>;
export const RANKING_READ_CONNECTION='RANKING_READ_CONNECTION';
export function configuredRankingReadDatabase():RankingReadConnection|null {
  const mode=process.env.RANKING_READ_MODE??'legacy';
  if(mode==='legacy')return null;
  if(mode!=='local')throw new Error('RANKING_READ_MODE must be legacy or local');
  if(!process.env.RANKING_READ_DATABASE_URL)throw new Error('Set the restricted RANKING_READ_DATABASE_URL for local reads');
  return createRankingReadDatabase(process.env.RANKING_READ_DATABASE_URL);
}

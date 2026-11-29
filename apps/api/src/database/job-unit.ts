import {Prisma} from '@prisma/client';

export const JOB_LEASE_MS=120_000;
export const JOB_HEARTBEAT_MS=15_000;
export interface JobLease {jobId:string;workerId:string;version:number}
export interface JobUnit {lease:JobLease;key:string;inputHash:string;advance?:boolean;projectionFingerprint?:string}

/** A disconnected/previous worker must stop without finishing or rejecting the job. */
export class JobLeaseLostError extends Error {
  constructor() {super('Queue job lease is no longer current');}
}

/** Do not expose payloads, raw SQL, or identifiers in a recovery diagnostic. */
export class JobUnitMismatchError extends Error {
  constructor() {super('Queue unit input differs from its durable receipt');}
}

/** A later validation/policy change must not erase a partially committed file. */
export class JobPartialFailureError extends Error {
  constructor() {super('A partially committed import must remain recoverable');}
}

export async function lockJobLease(tx:Prisma.TransactionClient,lease:JobLease) {
  const rows=await tx.$queryRaw<{id:string}[]>`
    SELECT id FROM queue_jobs WHERE id=${lease.jobId} AND state='processing'
      AND worker_id=${lease.workerId} AND lease_version=${lease.version} AND lease_until>clock_timestamp()
    FOR UPDATE`;
  if(!rows.length)throw new JobLeaseLostError();
}

/** Called INSIDE the source transaction, never as a second commit after it. */
export async function withJobUnit<T>(tx:Prisma.TransactionClient,unit:JobUnit|undefined,work:()=>Promise<T>):Promise<T> {
  if(!unit)return work();
  if(!/^[a-zA-Z0-9:_-]{1,128}$/.test(unit.key)||!/^[a-f0-9]{64}$/.test(unit.inputHash))throw new JobUnitMismatchError();
  await lockJobLease(tx,unit.lease);
  const previous=await tx.queueJobUnit.findUnique({where:{jobId_key:{jobId:unit.lease.jobId,key:unit.key}}});
  if(previous) {
    if(previous.inputHash!==unit.inputHash)throw new JobUnitMismatchError();
    return previous.result as T;
  }
  const result=await work();
  const serialized=JSON.parse(JSON.stringify(result??null)) as Prisma.InputJsonValue|null;
  await tx.queueJobUnit.create({data:{jobId:unit.lease.jobId,key:unit.key,inputHash:unit.inputHash,
    result:serialized===null?Prisma.JsonNull:serialized}});
  // Re-check the DB clock at commit, not the worker's clock or a cached heartbeat.
  // This row lock also prevents another worker's takeover during the transaction.
  const changed=await tx.$executeRaw`
    UPDATE queue_jobs SET lease_until=clock_timestamp()+${JOB_LEASE_MS}::int*interval '1 millisecond',
      heartbeat_at=clock_timestamp(),completed_units=completed_units+${unit.advance?1:0}::int,
      retry_baseline=CASE WHEN ${!!unit.advance} THEN GREATEST(attempts-1,0) ELSE retry_baseline END
    WHERE id=${unit.lease.jobId} AND state='processing' AND worker_id=${unit.lease.workerId}
      AND lease_version=${unit.lease.version} AND lease_until>clock_timestamp()`;
  if(!changed)throw new JobLeaseLostError();
  return result;
}

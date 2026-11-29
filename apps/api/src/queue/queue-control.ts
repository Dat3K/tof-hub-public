/** SSH-only operator entry point. No HTTP endpoint and no worker/bootstrap side effects. */
import {ConflictException,HttpException} from '@nestjs/common';
import {createDatabase} from '../database/database.module';
import {PrismaQueueStore} from './job-queue.store';
import {NotificationsService} from '../notifications/notifications.service';
import {importProjectionFingerprint} from '../players/source-import';

async function main() {
  const [action,id,...extra]=process.argv.slice(2);
  if(extra.length||!['status','quarantine','retry','replay'].includes(action)||
    (action==='status'?id!==undefined:!id||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)))
    throw new ConflictException('Usage: queue-control.js status | quarantine UUID | retry UUID | replay UUID');
  const database=createDatabase();
  if(!database)throw new ConflictException('The authoritative PostgreSQL queue is required');
  try {
    const store=new PrismaQueueStore(database.prisma);
    if(action==='status'){console.log(JSON.stringify(await store.recoveryStatus()));return;}
    const target=await store.get(id);
    const recoveryVersion=target?.kind==='build-import'?(await import('../build/build-import.service')).buildRecoveryVersion()
      :(await import('../ranking/inspect-import.service')).recoveryVersion();
    const job=action==='quarantine'?await store.quarantine(id,'OperatorQuarantine')
      :action==='replay'?await store.replay(id,recoveryVersion,importProjectionFingerprint())
      :await store.resume(id,recoveryVersion,importProjectionFingerprint());
    // This only persists the existing notification outbox. The single Telegram
    // controller remains responsible for delivery; do not start another poller.
    await new NotificationsService(database.prisma).importInterrupted(action==='replay'?(await store.get(id))!:job,
      action==='replay'?'OperatorReplay':action==='retry'?'OperatorRetry':'OperatorQuarantine');
    console.log(JSON.stringify({id:job.id,seq:job.seq,state:job.state,completed:job.completedUnits,total:job.totalUnits,
      quarantinedAt:job.quarantinedAt,attempts:job.attempts}));
  } finally {await database.close();}
}
main().catch(error=>{
  console.error(error instanceof HttpException?error.message:'Queue control failed; inspect the database connection and installed release');
  process.exitCode=1;
});

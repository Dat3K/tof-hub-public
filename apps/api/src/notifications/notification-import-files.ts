import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { SEALED_FILES, type SealedFileKind } from '@tof-hub/contracts';
import { binaryPayloadParts, binaryStreamParts, DATABASE_BINARY_PART_BYTES, DATABASE_BINARY_TRANSACTION_TIMEOUT_MS, readBinaryPayload } from '../database/binary-payload';
import {StreamedEnvelope} from '../import/streamed-envelope';
import { TelegramClient, TelegramFailure } from './telegram-client';
import {withJobUnit,type JobUnit} from '../database/job-unit';
import type {NotificationEvent} from '@tof-hub/contracts';
import {importFileNotificationText,type ImportFileJob} from './notification-format';

// Bound each worker read and multipart allocation, including .tofplayers files larger than Telegram's file limit.
export const IMPORT_FILE_PART_BYTES = 8 * 1024 * 1024;
export interface ImportFileOwner { uid: string | null; nickname: string | null }

/** Called only after the importer's existing authentication/schema/policy checks, never by a public intake route. */
export class NotificationImportFiles {
  constructor(private readonly prisma: PrismaClient) {}

  async notify(event:NotificationEvent,telegram:TelegramClient,owner:string,allowCreate:boolean):Promise<'handled'|'deferred'|'unhandled'> {
    if(!event.jobId||!['players-import','build-import'].includes(event.action??''))return 'unhandled';
    // The verified document is the intake notification. Queue run numbers are
    // internal operations of that same file, not separate file uploads.
    if(event.type==='queue.queued')return 'handled';
    const job=await this.prisma.queueJob.findUnique({where:{id:event.jobId},select:{archiveSha256:true,requestHash:true}});
    const sha256=job?.archiveSha256??event.files?.[0]?.sha256??job?.requestHash;
    if(!sha256)return 'unhandled';
    const kind=event.action==='build-import'?'build':'players';
    const file=await this.prisma.notificationImportFile.findFirst({where:{environment:event.environment,kind,sha256,part:1},
      select:{messageId:true,createdAt:true,ownerUid:true,ownerNickname:true}});
    // A refused source has no accepted archive. Fresh seals of the same refused
    // capture must update one diagnostic instead of producing a card per attempt.
    const sourceRefusal=kind==='players'&&!file&&event.state==='failed'&&event.code==='400'
      &&event.message?.includes('cannot enter Ranking')&&event.requester;
    const refusalKey=sourceRefusal?createHash('sha256').update(JSON.stringify([event.requester,event.message,event.at.slice(0,10)])).digest('hex'):null;
    const key=refusalKey?`${event.environment}:file:players:refused:${refusalKey}`:`${event.environment}:file:${kind}:${sha256}`;
    const existing=await this.prisma.notificationMessage.findUnique({where:{id:key}});
    if(!allowCreate&&!existing)return 'handled';
    // Give the independent archive sender time to post the document first.
    if(file&&!file.messageId)return 'deferred';
    const jobs=await this.prisma.queueJob.findMany({where:{kind:event.action,archiveSha256:sha256},orderBy:{seq:'desc'},take:5,
      select:{id:true,seq:true,kind:true,state:true,createdAt:true,startedAt:true,finishedAt:true,result:true,error:true,
        completedUnits:true,totalUnits:true,attempts:true,quarantinedAt:true,lastErrorCode:true}});
    const text=importFileNotificationText(event,sha256,jobs as ImportFileJob[],file??undefined);
    if(file?.messageId) {
      try {
        await telegram.call('editMessageCaption',{chat_id:owner,message_id:file.messageId,caption:text});
        await this.prisma.notificationMessage.upsert({where:{id:key},create:{id:key,messageId:file.messageId},update:{messageId:file.messageId}});
        return 'handled';
      } catch(error) {
        if(error instanceof TelegramFailure&&error.unchanged) {
          await this.prisma.notificationMessage.upsert({where:{id:key},create:{id:key,messageId:file.messageId},update:{messageId:file.messageId}});
          return 'handled';
        }
        if(!(error instanceof TelegramFailure&&error.missingMessage))throw error;
        if(!allowCreate)return 'handled';
      }
    }
    if(existing&&existing.messageId!==file?.messageId) {
      try {await telegram.call('editMessageText',{chat_id:owner,message_id:existing.messageId,text});return 'handled';}
      catch(error) {
        if(error instanceof TelegramFailure&&error.unchanged)return 'handled';
        if(!(error instanceof TelegramFailure&&error.missingMessage))throw error;
        if(!allowCreate)return 'handled';
      }
    }
    const sent=await telegram.call<{message_id:number}>('sendMessage',{chat_id:owner,text,
      ...(file?.messageId?{reply_parameters:{message_id:file.messageId,allow_sending_without_reply:true}}:{}),
      link_preview_options:{is_disabled:true}});
    await this.prisma.notificationMessage.upsert({where:{id:key},create:{id:key,messageId:sent.message_id},update:{messageId:sent.message_id}});
    return 'handled';
  }

  async add(kind: SealedFileKind, envelope: unknown, environment: 'normal' | 'local', owner?: ImportFileOwner, jobUnit?:JobUnit) {
    // The HTTP import APIs receive JSON, so preserve the encrypted envelope, not original whitespace or filename.
    // Never accept the wish queue wrapper: it includes private device access tokens.
    const payload = envelope instanceof StreamedEnvelope?null:Buffer.from(JSON.stringify(envelope));
    const metadata=envelope instanceof StreamedEnvelope?await envelope.canonicalMetadata():
      {size:payload!.length,sha256:createHash('sha256').update(payload!).digest('hex')};
    if (!metadata.size || metadata.size > SEALED_FILES[kind].maxBytes) throw new Error('Import archive exceeds file limit');
    const {sha256}=metadata,parts = Math.ceil(metadata.size / IMPORT_FILE_PART_BYTES);
    const read=()=>envelope instanceof StreamedEnvelope?envelope.canonical():(async function*(){yield payload!;})();
    const filename = `${kind}-${sha256}${SEALED_FILES[kind].extension}`;
    await this.prisma.$transaction(tx=>withJobUnit(tx,jobUnit,async()=>{
      // Request hashes cover original upload bytes, while filenames cover canonical JSON.
      if(jobUnit)await tx.queueJob.update({where:{id:jobUnit.lease.jobId},data:{archiveSha256:sha256}});
      for await(const chunk of binaryStreamParts(read(),metadata.size,IMPORT_FILE_PART_BYTES)) {
        const part=chunk.part+1;
        // Commit every part together. Re-importing the same envelope does not create a second document.
        const id = `${environment}:${kind}:${sha256}:${part}`;
        const bytes = chunk.bytes;
        const chunked = bytes.length > DATABASE_BINARY_PART_BYTES;
        const inserted = await tx.notificationImportFile.createMany({ data: [{
          id, sha256, environment, kind, part, parts,
          filename: parts === 1 ? filename : `${filename}.part${part}-of-${parts}`,
          ownerUid: owner?.uid&&/^\d{6,24}$/.test(owner.uid)?owner.uid:null, ownerNickname: owner?.nickname?.slice(0,64) ?? null,
          ...(chunked ? {payloadBytes: bytes.length} : {payload: new Uint8Array(bytes)}),
        }], skipDuplicates: true });
        if (chunked && inserted.count) for (const chunk of binaryPayloadParts(bytes)) {
          await tx.notificationImportFilePayloadChunk.create({data: {fileId: id, ...chunk}, select: {part: true}});
        }
      }
    }), { timeout: DATABASE_BINARY_TRANSACTION_TIMEOUT_MS, maxWait: 5000 });
  }

  async deliver(telegram: TelegramClient, owner: string) {
    const row = await this.prisma.notificationImportFile.findFirst({
      where: { deliveredAt: null, nextAttemptAt: { lte: new Date() }, OR: [{payloadBytes: {not: null}}, {payload: {not: null}}] },
      orderBy: [{ createdAt: 'asc' }, { part: 'asc' }],
      select: {id: true, environment: true, kind: true, filename: true, sha256: true, part: true, parts: true,
        ownerUid: true, ownerNickname: true, payloadBytes: true, attempts: true},
    });
    if (!row) return;
    try {
      const size = row.payloadBytes ?? (await this.prisma.$queryRaw<{size: number}[]>`
        SELECT octet_length(payload) AS size FROM notification_import_files WHERE id=${row.id}`)[0]?.size;
      if (!size) throw new Error('Missing encrypted import archive');
      const payload = await readBinaryPayload(size, async (part, offset, length) => {
        if (row.payloadBytes !== null) {
          return (await this.prisma.notificationImportFilePayloadChunk.findUnique({
            where: {fileId_part: {fileId: row.id, part}}, select: {bytes: true},
          }))?.bytes;
        }
        const [legacy] = await this.prisma.$queryRaw<{bytes: Uint8Array | null}[]>`
          SELECT substring(payload FROM ${offset + 1}::int FOR ${length}::int) AS bytes FROM notification_import_files WHERE id=${row.id}`;
        return legacy?.bytes;
      });
      const caption = `${row.environment === 'local' ? '[LOCAL] ' : ''}ToF Hub · ${row.kind==='build'?'build file':row.kind==='players'?'players file':'wish history'}\n`
        + `Player: ${row.ownerNickname?.replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').slice(0,64) || 'Unknown'}\nUID: ${row.ownerUid || 'Unknown'}\n`
        + `File integrity verified; game-data authenticity is not attested.\n`
        + `${row.parts > 1 ? `Part ${row.part}/${row.parts}; join in order.\n` : ''}File ID: ${row.sha256.slice(0,12)}…${row.sha256.slice(-8)}`;
      const sent = await telegram.document(owner, row.filename, payload, caption);
      await this.prisma.notificationImportFile.update({ where: { id: row.id }, data: {
        deliveredAt: new Date(), messageId: sent.message_id, payload: null, payloadBytes: null, payloadChunks: {deleteMany: {}},
      } });
    } catch (error) {
      // Telegram timeouts can mean the file arrived but the acknowledgement was lost: at-least-once delivery.
      const delay = error instanceof TelegramFailure && error.retryAfter ? error.retryAfter * 1000
        : Math.min(60 * 60 * 1000, 5000 * 2 ** Math.min(row.attempts, 10));
      await this.prisma.notificationImportFile.update({ where: { id: row.id }, data: {
        attempts: { increment: 1 }, nextAttemptAt: new Date(Date.now() + delay),
      } });
      console.warn('Import file delivery deferred');
    }
  }
}

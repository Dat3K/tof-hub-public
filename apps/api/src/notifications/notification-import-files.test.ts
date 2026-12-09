import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { DATABASE_BINARY_PART_BYTES } from '../database/binary-payload';
import { NotificationImportFiles, IMPORT_FILE_PART_BYTES } from './notification-import-files';
import { NotificationsService } from './notifications.service';
import { TelegramClient, TelegramFailure } from './telegram-client';
import {StreamedEnvelope} from '../import/streamed-envelope';

afterEach(() => vi.unstubAllEnvs());

describe('Encrypted import file delivery', () => {
  it('updates one file reply across repeated jobs and ignores a late older result',async()=>{
    const sha256='a'.repeat(64),id='319d693a-2d99-40c1-8a21-2ad943962142';
    let message:{id:string;messageId:number}|null=null;
    const first={id,seq:582,kind:'build-import',state:'complete',createdAt:new Date('2026-11-28T19:07:49Z'),
      startedAt:new Date('2026-11-28T19:07:50Z'),finishedAt:new Date('2026-11-28T19:09:37Z'),result:{uid:'1303032510',name:'Fixture',gear:12},error:null};
    let jobs=[first];
    const prisma={queueJob:{findUnique:vi.fn(async()=>({archiveSha256:sha256})),findMany:vi.fn(async()=>jobs)},
      notificationImportFile:{findFirst:vi.fn(async()=>({messageId:1163,createdAt:new Date('2026-11-28T18:56:54Z'),ownerUid:'1303032510',ownerNickname:'Fixture'}))},
      notificationMessage:{findUnique:vi.fn(async()=>message),upsert:vi.fn(async({create}:{create:{id:string;messageId:number}})=>{message=create;})}};
    const call=vi.fn().mockResolvedValue({message_id:2000}),telegram={call} as unknown as TelegramClient;
    const files=new NotificationImportFiles(prisma as never);
    const event={id,jobId:id,seq:582,action:'build-import' as const,environment:'normal' as const,category:'queue' as const,type:'queue.finished' as const,state:'complete' as const,at:new Date().toISOString()};
    expect(await files.notify({...event,type:'queue.queued'},telegram,'123',true)).toBe('handled');
    expect(call).not.toHaveBeenCalled();
    await files.notify(event,telegram,'123',true);
    jobs=[{...first,id:'7e0baeb4-7bed-4a16-87a8-8cec8b43888c',seq:583,finishedAt:new Date('2026-11-28T19:11:00Z')},first];
    await files.notify({...event,seq:583,jobId:jobs[0]!.id},telegram,'123',true);
    await files.notify(event,telegram,'123',true);
    expect(call.mock.calls.every(([method])=>method==='editMessageCaption')).toBe(true);
    expect(call.mock.calls[0]![1].message_id).toBe(1163);
    const caption=call.mock.calls.at(-1)![1].caption;
    expect(caption).toContain('Status: Completed');
    expect(caption).not.toContain('File integrity verified');
    expect(caption).not.toContain('operation: #');
    expect(caption).not.toContain('#582');
    expect(caption).not.toContain(sha256);
    expect(caption).not.toContain(id);
    expect(caption.length).toBeLessThanOrEqual(1024);
  });
  it('updates one refusal diagnostic for fresh seals from the same requester, keeping other requesters separate',async()=>{
    const messages=new Map<string,{id:string;messageId:number}>();
    let sha256='a'.repeat(64),messageId=2000;
    const prisma={queueJob:{findUnique:vi.fn(async()=>({requestHash:sha256})),findMany:vi.fn(async()=>[])},
      notificationImportFile:{findFirst:vi.fn(async()=>null)},notificationMessage:{findUnique:vi.fn(async({where}:{where:{id:string}})=>messages.get(where.id)),
        upsert:vi.fn(async({create}:{create:{id:string;messageId:number}})=>{messages.set(create.id,create);})}};
    const call=vi.fn<(method:string,body:Record<string,unknown>)=>Promise<{message_id:number}>>(async()=>({message_id:messageId++}));
    const files=new NotificationImportFiles(prisma as never);
    const event={id:'event',jobId:'job',action:'players-import' as const,environment:'normal' as const,category:'errors' as const,
      type:'error' as const,state:'failed' as const,code:'400',message:'Players capture cannot enter Ranking: the game client could not be verified.',
      requester:'requester-a',at:'2026-12-02T10:00:00Z'};
    await files.notify(event,{call} as unknown as TelegramClient,'123',true);
    sha256='b'.repeat(64);
    await files.notify({...event,id:'event-2',jobId:'job-2'}, {call} as unknown as TelegramClient,'123',true);
    await files.notify({...event,requester:'requester-b'}, {call} as unknown as TelegramClient,'123',true);
    expect(call.mock.calls.map(([method])=>method)).toEqual(['sendMessage','editMessageText','sendMessage']);
    expect(messages.size).toBe(2);
  });

  it('defers status until the encrypted document arrives instead of creating a second message',async()=>{
    const files=new NotificationImportFiles({queueJob:{findUnique:async()=>({archiveSha256:'a'.repeat(64)})},
      notificationImportFile:{findFirst:async()=>({messageId:null,createdAt:new Date('2020-01-01')})},
      notificationMessage:{findUnique:async()=>null}} as never);
    const call=vi.fn();
    expect(await files.notify({id:'event',jobId:'job',action:'players-import',environment:'normal',category:'queue',
      type:'queue.finished',state:'complete',at:new Date().toISOString()}, {call} as unknown as TelegramClient,'123',true)).toBe('deferred');
    expect(call).not.toHaveBeenCalled();
  });

  it('does not recreate a deleted document notification when its category is disabled',async()=>{
    const files=new NotificationImportFiles({queueJob:{findUnique:async()=>({archiveSha256:'a'.repeat(64)}),findMany:async()=>[]},
      notificationImportFile:{findFirst:async()=>({messageId:12,createdAt:new Date(),ownerUid:null,ownerNickname:null})},
      notificationMessage:{findUnique:async()=>({messageId:12})}} as never);
    const call=vi.fn().mockRejectedValue(new TelegramFailure(400,0,false,true));
    expect(await files.notify({id:'event',jobId:'job',action:'players-import',environment:'normal',category:'queue',
      type:'queue.finished',state:'complete',at:new Date().toISOString()}, {call} as unknown as TelegramClient,'123',false)).toBe('handled');
    expect(call).toHaveBeenCalledOnce();
    expect(call.mock.calls[0]![0]).toBe('editMessageCaption');
  });

  it('sends an actual multipart document and does not expose tokens in transport errors', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { message_id: 42 } })));
    const client = new TelegramClient('private-token', fetcher);
    await expect(client.document('123', 'file.tofbuild', Buffer.from('encrypted'), 'validated')).resolves.toEqual({ message_id: 42 });
    const request = fetcher.mock.calls[0]![1]!;
    const form = request.body as FormData;
    expect(form.get('chat_id')).toBe('123');
    expect(form.get('caption')).toBe('validated');
    const file = form.get('document') as File;
    expect(file.name).toBe('file.tofbuild');
    expect(await file.text()).toBe('encrypted');
    expect(request.headers).toBeUndefined(); // fetch supplies the multipart boundary.
    fetcher.mockRejectedValue(new Error('https://api.telegram.org/botprivate-token'));
    await expect(client.document('123', 'file.tofbuild', Buffer.from('x'), '')).rejects.toThrow('Telegram request failed (0)');
  });

  it.each([false,true])('persists every encrypted byte, splits reversibly, and deduplicates re-imports (streamed: %s)', async streamed => {
    type FileRow = { id: string; payload?: Uint8Array; payloadBytes?: number; filename: string; sha256: string; parts: number };
    const rows = new Map<string, FileRow>();
    const chunks = new Map<string, Uint8Array>();
    const table = {
      createMany: vi.fn(async ({ data: [row] }: { data: [FileRow] }) => {
        if (rows.has(row.id)) return {count: 0};
        rows.set(row.id, row);
        return {count: 1};
      }),
      findFirst: async () => rows.values().next().value,
      update: vi.fn(),
    };
    const chunkTable = {
      create: vi.fn(async ({data}: {data: {fileId: string; part: number; bytes: Uint8Array}}) => {
        chunks.set(`${data.fileId}:${data.part}`, data.bytes);
      }),
      findUnique: async ({where: {fileId_part}}: {where: {fileId_part: {fileId: string; part: number}}}) =>
        ({bytes: chunks.get(`${fileId_part.fileId}:${fileId_part.part}`)}),
    };
    const models = {notificationImportFile: table, notificationImportFilePayloadChunk: chunkTable};
    const prisma = {...models, $transaction: async (work: (tx: unknown) => Promise<void>) => work(models)};
    const files = new NotificationImportFiles(prisma as never);
    const envelope = { format: 'tof-hub-players-sealed', version:1,key_id:'fixture',wrapped_key:'AA',nonce:'AA',
      ciphertext: Buffer.alloc(6*1024*1024+30,123).toString('base64url'), tag: 'preserved' };
    const source=streamed?await StreamedEnvelope.read(Buffer.from(JSON.stringify(envelope,null,2)),'players'):envelope;
    await files.add('players', source, 'normal', {uid:'1302104471',nickname:'Owner'});
    await files.add('players', source, 'normal', {uid:'1302104471',nickname:'Owner'});
    expect(rows.size).toBe(2);
    const [first, last] = [...rows.values()];
    expect(first).toMatchObject({ownerUid:'1302104471',ownerNickname:'Owner',payloadBytes:IMPORT_FILE_PART_BYTES});
    expect(first!.payload).toBeUndefined();
    expect(chunkTable.create).toHaveBeenCalledTimes(IMPORT_FILE_PART_BYTES / DATABASE_BINARY_PART_BYTES);
    expect([...chunks.values()].every(bytes => bytes.length <= DATABASE_BINARY_PART_BYTES)).toBe(true);
    const document = vi.fn().mockResolvedValue({message_id: 42});
    await files.deliver({document} as unknown as TelegramClient, '123');
    const joined = Buffer.concat([document.mock.calls[0]![2], last!.payload!]);
    expect(JSON.parse(joined.toString())).toEqual(envelope);
    expect(first!.sha256).toBe(createHash('sha256').update(joined).digest('hex'));
    expect([...rows.values()].every(row => row.parts === 2 && row.filename.includes('.tofplayers.part'))).toBe(true);
  },30_000);

  it('clears bytes only after Telegram acknowledges them and retains bytes on rate limits', async () => {
    const row = { id: 'file', kind: 'build', environment: 'normal', filename: 'file.tofbuild', sha256: 'a'.repeat(64),
      ownerUid:'1302104471',ownerNickname:'Owner\nName',part: 1, parts: 1, attempts: 0, payloadBytes: null };
    const update = vi.fn();
    const legacy = Buffer.from('encrypted');
    const files = new NotificationImportFiles({
      notificationImportFile: {findFirst: async () => row, update},
      $queryRaw: async ([sql]: TemplateStringsArray) => sql?.includes('octet_length') ? [{size: legacy.length}] : [{bytes: legacy}],
    } as never);
    const document = vi.fn().mockRejectedValue(new TelegramFailure(429, 60));
    const start = Date.now();
    await files.deliver({ document } as unknown as TelegramClient, '123');
    expect(update.mock.calls[0]![0].data).not.toHaveProperty('payload');
    expect(update.mock.calls[0]![0].data.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(start + 60_000);
    document.mockResolvedValue({ message_id: 42 });
    await files.deliver({ document } as unknown as TelegramClient, '123');
    expect(update.mock.calls[1]![0].data).toMatchObject({payload: null, payloadBytes: null, payloadChunks: {deleteMany: {}}, messageId: 42, deliveredAt: expect.any(Date)});
    expect(document.mock.calls[1]![3]).not.toContain('game-data authenticity is not attested');
    expect(document.mock.calls[1]![3]).toContain('Player: Owner Name\nUID: 1302104471');
  });

  it('keeps the feature off by default and fails closed when enabled without durable intake', async () => {
    vi.stubEnv('TELEGRAM_MODE', 'producer');
    vi.stubEnv('TELEGRAM_IMPORT_FILES', 'false');
    await expect(new NotificationsService(null).acceptedImport('build', {})).resolves.toBeUndefined();
    vi.stubEnv('TELEGRAM_IMPORT_FILES', 'true');
    await expect(new NotificationsService(null).acceptedImport('build', {})).rejects.toThrow('storage is unavailable');
  });

  it('honors pause without dropping files, independently of the text queue category', async () => {
    vi.stubEnv('TELEGRAM_MODE', 'controller'); vi.stubEnv('TELEGRAM_IMPORT_FILES', 'true');
    vi.stubEnv('TELEGRAM_OWNER_ID', '123'); vi.stubEnv('TELEGRAM_BOT_TOKEN', 'test');
    const findFirst = vi.fn(async () => null);
    let pausedUntil: string | null = new Date(Date.now() + 60_000).toISOString();
    const service = new NotificationsService(null);
    Object.assign(service, { store: { prisma: { notificationImportFile: { findFirst } },
      settings: async () => ({ queue: false, pausedUntil }), lock: async (_key: number, work: () => Promise<void>) => work() } });
    const deliver = () => (service as unknown as { deliverFiles: () => Promise<void> }).deliverFiles();
    await deliver(); expect(findFirst).not.toHaveBeenCalled();
    pausedUntil = null;
    await deliver(); expect(findFirst).toHaveBeenCalledOnce();
  });
});

import { sanitizeErrorMessage, type NotificationEvent, type BuildImportPublication } from '@tof-hub/contracts';
import type { StoredJob } from '../queue/job-queue.store';

const ACTIONS = { 'wish-import': 'Wish history upload', 'players-import': 'Players upload',
  'build-import': 'Build upload', 'build-profile': 'Save build profile' };

const METRIC_LABELS = { visual: 'Visual', dataTrust: 'Data trust', usability: 'Usability', usefulness: 'Usefulness', aiTrace: 'AI visibility' };
const QUALITY = ['visual', 'dataTrust', 'usability', 'usefulness'] as const;
const NOTE_LABELS = { idea: '💡 Idea', data: '📊 Data', interface: '🖥 Interface', translation: '🌐 Translation', other: '📝 Other' };
const SOURCE_LABELS = { footer: 'footer link', prompt: 'invitation', direct: 'direct link' };
const DEVICE_LABELS = { desktop: '🖥 Desktop', mobile: '📱 Mobile', tablet: '📱 Tablet', unknown: '❔ Unknown device' };
const PART_LIMIT = 3800;

/** Visitor text is escaped before it enters Telegram HTML; only this formatter produces tags. */
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Telegram limits the text left after entity parsing. */
const visibleLength = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&(?:amp|lt|gt|quot);/g, '_').length;
const siteUrl = () => { const value = process.env.SITE_URL ?? ''; return /^https:\/\/[^/?#]+$/.test(value) ? value : null; };
const link = (path: string, label: string) => { const site = siteUrl(); return site ? `<a href="${escape(site + path)}">${label}</a>` : label; };

function flag(country: string) { return String.fromCodePoint(...Array.from(country, char => 0x1f1a5 + char.charCodeAt(0))); }
function countryName(country: string) {
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(country) ?? country; } catch { return country; }
}
function when(at: string) {
  return `${new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }).format(new Date(at))} UTC`;
}
/** Split on code points so a part never ends inside a surrogate pair. */
function pieces(text: string, size: number) {
  const chars = Array.from(text), parts: string[] = [];
  for (let offset = 0; offset < chars.length; offset += size) parts.push(chars.slice(offset, offset + size).join(''));
  return parts;
}

/** Telegram HTML message parts. Each block is self-contained, so a part boundary never splits a tag. */
export function feedbackNotificationTexts(event: NotificationEvent): string[] {
  if (event.type !== 'feedback.submitted' || !event.feedback) throw new Error('Missing feedback');
  const value = event.feedback, client = value.client, origin = event.feedbackOrigin;
  const answered = QUALITY.map(metric => value.ratings[metric]).filter((score): score is number => score !== null);
  const average = answered.length ? answered.reduce((sum, score) => sum + score, 0) / answered.length : null;
  const mood = average === null ? '💬' : average >= 8 ? '🟢' : average >= 5 ? '🟡' : '🔴';
  const prefix = event.environment === 'local' ? '[LOCAL] ' : '';
  const title = `${prefix}${mood} <b>New site review</b>${average === null ? '' : ` · avg <b>${Number(average.toFixed(1))}</b>/10`}`;

  const player = client.player
    ? `👤 <b>${escape(client.player.nickname ?? 'Unknown nickname')}</b> · <code>${client.player.uid}</code> · ${link(`/tools/ranking/?q=${client.player.uid}`, 'ranking')}`
      + '\n<i>character remembered in this browser, unverified</i>'
    : '👤 <i>No character linked in this browser</i>';
  const place = [origin?.country ? `${flag(origin.country)} ${escape(countryName(origin.country))}` : 'Unknown country',
    ...(client.timeZone ? [escape(client.timeZone)] : [])].join(' · ');
  const device = [DEVICE_LABELS[origin?.device ?? 'unknown'], origin?.os, origin?.browser, client.screen?.replace('x', '×')]
    .filter(Boolean).map(part => escape(part!)).join(' · ');
  const bar = (score: number | null) => score === null ? '··········  skipped' : `${'█'.repeat(score)}${'░'.repeat(10 - score)} ${String(score).padStart(2)}`;
  const scores = [...QUALITY.map(metric => `${METRIC_LABELS[metric].padEnd(13)} ${bar(value.ratings[metric])}`),
    `${METRIC_LABELS.aiTrace.padEnd(13)} ${bar(value.ratings.aiTrace)}`, '10 = AI is very noticeable'].join('\n');

  const blocks = [
    `${title}\n<i>${when(event.at)} · ${escape(value.locale.toUpperCase())} · via ${SOURCE_LABELS[value.source]}</i>`,
    [player, `🌍 ${place}`, device].join('\n'),
    `<pre>${escape(scores)}</pre>`,
    ...(value.aiComment ? pieces(value.aiComment, 3000).map((piece, index) =>
      `🤖 <b>About AI</b>${index ? ' (cont.)' : ''}\n<blockquote>${escape(piece)}</blockquote>`) : []),
    ...value.notes.flatMap((note, index) => pieces(note.message, 3000).map((piece, part) =>
      `${NOTE_LABELS[note.category]} · ${note.page ? link(note.page, `<code>${escape(note.page)}</code>`) : '<i>whole site</i>'}`
      + `${value.notes.length > 1 ? ` · ${index + 1}/${value.notes.length}` : ''}${part ? ' (cont.)' : ''}`
      + `\n<blockquote expandable>${escape(piece)}</blockquote>`)),
    `<code>${event.id}</code>${event.release ? ` · release <code>${escape(event.release)}</code>` : ''}`,
  ];
  const parts: string[][] = [[]];
  for (const block of blocks) {
    const current = parts.at(-1)!;
    if (current.length && visibleLength([...current, block].join('\n\n')) > PART_LIMIT) parts.push([block]);
    else current.push(block);
  }
  if (parts.length === 1) return [parts[0]!.join('\n\n')];
  return parts.map((part, index) => (index
    ? [`${prefix}${mood} <b>Site review</b> · part ${index + 1}/${parts.length}`, ...part]
    : [`${part[0]} · <i>part 1/${parts.length}</i>`, ...part.slice(1)]).join('\n\n'));
}

export function notificationText(event: NotificationEvent): string {
  const prefix = event.environment === 'local' ? '[LOCAL] ' : '';
  const lines = event.type.startsWith('queue.')
    ? [`${prefix}${ACTIONS[event.action!]} · #${event.seq}`, `Status: ${event.state ?? 'queued'}`]
    : [`${prefix}${event.category === 'validation' ? 'Validation failure' : 'Error'} · ${event.source ?? 'API'}`];
  if (event.requester) lines.push(`Requester: ${event.requester}`);
  if (event.type === 'error' && event.action) lines.push(`Action: ${ACTIONS[event.action]} · #${event.seq}`);
  if (event.bytes !== undefined) lines.push(`Upload size: ${(event.bytes / 1024).toFixed(1)} KiB`);
  if (event.identity) lines.push(`Player: ${event.identity.nickname ?? 'Unknown'}${event.identity.uid ? ` · UID ${event.identity.uid}` : ''}`);
  if (event.counts) for (const [name, count] of Object.entries(event.counts)) lines.push(`${name}: ${count}`);
  if (event.durationMs !== undefined) lines.push(`Duration: ${(event.durationMs / 1000).toFixed(1)} s`);
  if (event.route) lines.push(`Route: ${event.route}`);
  if (event.code) lines.push(`Code: ${event.code}`);
  if (event.message) lines.push(`Details: ${event.message}`);
  if (event.digest) lines.push(`Digest: ${event.digest}`);
  if (event.progress) lines.push(`Progress: ${event.progress.completed}/${event.progress.total??'unknown'}`);
  if (event.attempt) lines.push(`Attempt: ${event.attempt}`);
  for(const file of event.files??[]) {
    lines.push(`Archived file: ${file.name}`,`SHA-256: ${file.sha256}`);
    if(file.messageId)lines.push(`Telegram message: ${file.messageId}`);
  }
  lines.push(`Time: ${event.at}`, `Event: ${event.jobId ?? event.id}`);
  return sanitizeErrorMessage(lines.join('\n')).slice(0, 3900);
}

/** Inspect only the handler's compact result; never parse a sealed upload to identify a queued user. */
export function queueResultSummary(job: Pick<StoredJob,'kind'>, result: unknown): Pick<NotificationEvent, 'identity' | 'counts'> {
  const value = result && typeof result === 'object' ? result as Record<string, unknown> : {};
  const identity: NonNullable<NotificationEvent['identity']> = {};
  if (typeof value.uid === 'string' && /^\d{6,24}$/.test(value.uid)) identity.uid = value.uid;
  if (typeof value.collectorUid === 'string' && /^\d{6,24}$/.test(value.collectorUid)) identity.uid = value.collectorUid;
  const nickname = value.name ?? value.nickname;
  if (typeof nickname === 'string') identity.nickname = nickname.slice(0, 64);
  const counts: NonNullable<NotificationEvent['counts']> = {};
  for (const key of ['total', 'stored', 'duplicates', 'rejected', 'inserted', 'unresolved', 'gear', 'backpack', 'observed'] as const) {
    if (typeof value[key] === 'number' && Number.isInteger(value[key]) && value[key] >= 0) counts[key] = value[key];
  }
  if (typeof value.files === 'number') counts.total = value.files;
  if (Array.isArray(value.players) && counts.total === undefined) counts.total = value.players.length;
  return { ...(Object.keys(identity).length ? { identity } : {}), ...(Object.keys(counts).length ? { counts } : {}) };
}

export type ImportFileJob=Pick<StoredJob,'id'|'seq'|'kind'|'state'|'createdAt'|'startedAt'|'finishedAt'|'result'|'error'|'completedUnits'|'totalUnits'|'attempts'|'quarantinedAt'|'lastErrorCode'>;
/** One compact owner card per encrypted file, independently of queue run IDs. */
export function importFileNotificationText(event:NotificationEvent,sha256:string,jobs:ImportFileJob[],owner?:{ownerUid:string|null;ownerNickname:string|null}):string {
  const latest=jobs[0],summary=latest?queueResultSummary(latest,latest.result):event;
  const identity=summary.identity??event.identity;
  const clean=(value:string)=>value.replace(/[\r\n\u0000-\u001f\u007f]/g,' ').slice(0,64);
  const nickname=identity?.nickname??owner?.ownerNickname;
  const uid=identity?.uid??owner?.ownerUid;
  const counts=summary.counts??event.counts;
  const state=latest?.state??event.state;
  const value=latest?.result&&typeof latest.result==='object'?latest.result as Record<string,unknown>:{};
  const publication=value.publication as BuildImportPublication|undefined;
  const status=latest?.quarantinedAt?'Paused for review':state==='complete'&&publication
    ?publication.status==='view-only'?'Not ranked — view only':publication.status==='profile-only'?'Player saved; gear not ranked'
      :publication.status==='pioneer'?'Saved to Pioneer ranking':'Gear saved to ranking'
    :state==='complete'?(counts?.rejected?'Completed with rejected records':'Completed')
    :state==='failed'?'Failed':state==='projecting'?'Data saved; ranking is updating':state==='processing'?'Processing':'Queued';
  const lines=[`${event.environment==='local'?'[LOCAL] ':''}${event.action==='build-import'?'Build file':'Players file'}${nickname?' · '+clean(nickname):''}`,
    ...(uid?['UID: '+uid]:[]),'Status: '+status];
  const labels={total:'Players',stored:'Saved',duplicates:'Already stored',rejected:'Rejected',inserted:'Added',unresolved:'Unresolved',gear:event.action==='build-import'?'Equipped gear':'Gear items',backpack:'Backpack gear',observed:'Observations'};
  if(counts)for(const [key,value] of Object.entries(counts))lines.push(`${labels[key as keyof typeof labels]}: ${value}`);
  if(state==='complete'&&publication) {
    const reasons:Record<NonNullable<BuildImportPublication['reason']>,string>={
      'unknown-client':'The game client could not be identified. Capture again with the latest app after checking the game installation.',
      'conflicting-client':'Game installation settings disagree. Check the selected client and capture again.',
      'test-client':'Taiwan/Korea DEV and unverified test clients cannot enter the live ranking.',
      'unknown-server':'The server is missing from the site catalog.',
      'unsupported-game':'This game version does not support gear ranking.',
      'outdated-exporter':'Update the capture app and capture again.',
    };
    if(publication.reason)lines.push('Reason: '+publication.reason,'Details: '+reasons[publication.reason]);
    if(publication.status==='ranked')lines.push(publication.buildSaved?'Build card: Saved':'Build card: Not saved — the recording was not completed. Stop capture and export again to save the card.');
  }
  if(latest?.startedAt)lines.push(`Queue wait: ${Math.max(0,(latest.startedAt.getTime()-latest.createdAt.getTime())/1000).toFixed(1)} s`);
  if(latest?.startedAt&&latest.finishedAt)lines.push(`Processing and ranking update: ${Math.max(0,(latest.finishedAt.getTime()-latest.startedAt.getTime())/1000).toFixed(1)} s`);
  if(latest?.totalUnits!=null&&state!=='complete')lines.push(`Saved progress: ${latest.completedUnits??0}/${latest.totalUnits}`);
  const relevant=!latest||latest.seq===event.seq;
  if(relevant&&event.code)lines.push('Reason: '+event.code);
  if(relevant&&event.message)lines.push('Details: '+event.message.slice(0,400));
  const at=latest?.finishedAt??latest?.startedAt??latest?.createdAt;
  if(at)lines.push('Operation time: '+at.toISOString().replace('T',' ').replace(/\.\d{3}Z$/,' UTC'));
  lines.push('File ID: '+sha256.slice(0,12)+'…'+sha256.slice(-8));
  // The same status can be the document caption, whose Telegram limit is 1024.
  const text=sanitizeErrorMessage(lines.join('\n'));
  return text.length<=1000?text:text.slice(0,999).replace(/[\uD800-\uDBFF]$/,'')+'…';
}

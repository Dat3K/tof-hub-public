import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { prepareJsonImport, prepareJsonImportBytes } from './json-import';
import { StreamedEnvelope } from './streamed-envelope';
import { withAuthenticatedEnvelopeStream } from './sealed-envelope';
import { decryptEnvelope, sealedEnvelopeSchema } from './sealed-envelope';

const privateKey = generateKeyPairSync('rsa', { modulusLength: 3072 }).privateKey;

describe('direct JSON import transport', () => {
  it('routes plain Players JSON through authenticated streaming without changing the payload', async () => {
    const payload = {version: 1, players: [], export_metadata: {exporter_name: 'test'}};
    const bytes = prepareJsonImportBytes('players', Buffer.from(JSON.stringify(payload)), privateKey);
    if (!Buffer.isBuffer(bytes)) throw new Error('HTTP JSON must become sealed bytes');
    const storedSource = {size: bytes.length, read: async function* () {
      for (let offset = 0; offset < bytes.length; offset += 17) yield bytes.subarray(offset, offset + 17);
    }};
    for (const input of [bytes, storedSource]) {
      const envelope = await StreamedEnvelope.read(prepareJsonImportBytes('players', input, privateKey), 'players');
      const actual = await withAuthenticatedEnvelopeStream({...envelope.header, ciphertext: () => envelope.ciphertext()}, privateKey, 1024, async read => {
        const chunks: Buffer[] = [];
        for await (const chunk of read()) chunks.push(Buffer.from(chunk));
        return JSON.parse(Buffer.concat(chunks).toString());
      });
      expect(actual).toEqual(payload);
    }
  });
  it('leaves sealed bytes to the streaming validator, which rejects truncation', async () => {
    const input = Buffer.from(JSON.stringify(prepareJsonImport('players', {version: 1, players: []}, privateKey)));
    expect(prepareJsonImportBytes('players', input, privateKey)).toBe(input);
    const partial = input.subarray(0, 100);
    expect(prepareJsonImportBytes('players', partial, privateKey)).toBe(partial);
    await expect(StreamedEnvelope.read(partial, 'players')).rejects.toThrow();
  });
  it.each([
    ['build', { format: 'tof-hub-build-capture', schemaVersion: 2 }],
    ['wish', { version: 2, batches: [] }],
    ['players', { version: 1, players: [] }],
  ] as const)('preserves %s JSON for its existing domain validator', (kind, payload) => {
    const envelope = sealedEnvelopeSchema(kind).parse(prepareJsonImport(kind, Buffer.from(JSON.stringify(payload)), privateKey));
    expect(decryptEnvelope(envelope, privateKey, 1024)).toEqual(payload);
  });
  it('does not reinterpret another import kind', () => {
    const payload = { version: 2, batches: [] };
    expect(prepareJsonImport('build', payload, privateKey)).toBe(payload);
  });
  it('retains existing sealed envelopes', () => {
    const envelope = { ciphertext: 'existing' };
    expect(prepareJsonImport('build', envelope, privateKey)).toBe(envelope);
  });
  it('rejects malformed JSON and unsafe object keys', () => {
    expect(() => prepareJsonImport('wish', Buffer.from('{'), privateKey)).toThrow();
    expect(() => prepareJsonImport('wish', Buffer.from('{"__proto__":{}}'), privateKey)).toThrow();
  });
});

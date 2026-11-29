// @vitest-environment node
import {createHash} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import {StreamedEnvelope} from './streamed-envelope';
import {binaryPayloadSource,BinaryPayloadReadError} from '../database/binary-payload';

const envelope={format:'tof-hub-players-sealed',version:1,key_id:'fixture',wrapped_key:'AA',nonce:'AA',
  ciphertext:Buffer.from('encrypted fixture bytes').toString('base64url'),tag:'AA'};
async function join(source:AsyncIterable<Uint8Array>){const parts:Uint8Array[]=[];for await(const part of source)parts.push(part);return Buffer.concat(parts);}

describe('Streamed encrypted envelope',()=>{
  it('retains original encrypted bytes but archives canonical JSON without a packed ciphertext string',async()=>{
    const raw=Buffer.from('\ufeff'+JSON.stringify(envelope,null,2));
    const source=await StreamedEnvelope.read(raw,'players');
    expect(source.header).toEqual({format:envelope.format,version:1,key_id:'fixture',wrapped_key:'AA',nonce:'AA',tag:'AA'});
    expect((await join(source.ciphertext())).toString()).toBe('encrypted fixture bytes');
    const canonical=Buffer.from(JSON.stringify(envelope));
    expect(await join(source.canonical())).toEqual(canonical);
    expect(await source.canonicalMetadata()).toEqual({size:canonical.length,sha256:createHash('sha256').update(canonical).digest('hex')});
  });

  it('decodes escaped key/value spellings and joins base64 fragments canonically at every remainder',async()=>{
    for(const size of [1,2,3,4,12287,12288,12289,49153]) {
      const ciphertext=Buffer.alloc(size,123).toString('base64url'),value={...envelope,ciphertext};
      const encoded=JSON.stringify(value).replace('"ciphertext"','"cipher\\u0074ext"')
        .replace(ciphertext,ciphertext.replace(/./g,char=>'\\u'+char.charCodeAt(0).toString(16).padStart(4,'0')));
      const source=await StreamedEnvelope.read(Buffer.from(encoded),'players');
      expect(await join(source.ciphertext())).toEqual(Buffer.alloc(size,123));
      expect(await join(source.canonical())).toEqual(Buffer.from(JSON.stringify(value)));
    }
  },20_000);

  it.each([
    (text:string)=>text.slice(0,-1),
    (text:string)=>text+'{}',
    (text:string)=>text.replace('"version":1','"version":{}'),
    (text:string)=>text.replace('"version":1','"version":"1"'),
    (text:string)=>text.replace('"version":1','"version":1,"version":1'),
    (text:string)=>text.replace('"version":1','"version":1,"extra":1'),
    (text:string)=>text.replace('"key_id":"fixture",',''),
    (text:string)=>text.replace('"key_id":"fixture"','"key_id":null'),
    (text:string)=>text.replace(envelope.ciphertext,'A'),
    (text:string)=>text.replace(envelope.ciphertext,'AB'),
    (text:string)=>text.replace(envelope.ciphertext,'A='),
    (text:string)=>text.replace(envelope.ciphertext,''),
  ])('refuses damaged, incomplete, repeated or invalid fields before returning a source',async mutate=>{
    await expect(StreamedEnvelope.read(Buffer.from(mutate(JSON.stringify(envelope))),'players')).rejects.toThrow();
  });

  it('validates strict UTF-8, the first signature and file kind',async()=>{
    await expect(StreamedEnvelope.read(Buffer.from(JSON.stringify(envelope)),'build')).rejects.toThrow('Wrong file type');
    await expect(StreamedEnvelope.read(Buffer.concat([Buffer.from(JSON.stringify(envelope).slice(0,-1)),Buffer.from([0xff]),Buffer.from('} downstream')]),'players')).rejects.toThrow();
    await expect(StreamedEnvelope.read(Buffer.from('{"version":1,"format":"tof-hub-players-sealed"}'),'players')).rejects.toThrow('Not a sealed');
  });

  it('preserves a storage failure as retryable while reading the header or a later pass',async()=>{
    const failure=binaryPayloadSource(100,async()=>{throw Error('private driver detail');});
    await expect(StreamedEnvelope.read(failure,'players')).rejects.toBeInstanceOf(BinaryPayloadReadError);
    const buffer=Buffer.from(JSON.stringify(envelope));let available=true;
    const input=binaryPayloadSource(buffer.length,async()=>available?buffer:null);
    const source=await StreamedEnvelope.read(input,'players');available=false;
    await expect(join(source.ciphertext())).rejects.toBeInstanceOf(BinaryPayloadReadError);
  });
});

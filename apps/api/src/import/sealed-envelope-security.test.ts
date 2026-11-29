// @vitest-environment node
import {constants,createCipheriv,generateKeyPairSync,publicEncrypt,randomBytes} from 'node:crypto';
import {describe,expect,it,vi} from 'vitest';
import {decryptEnvelope,withAuthenticatedEnvelopeStream} from './sealed-envelope';
const pair=generateKeyPairSync('rsa',{modulusLength:2048});
function seal(text:string) {
  const key=randomBytes(32),nonce=randomBytes(12),format='tof-hub-build-sealed',key_id='test';
  const cipher=createCipheriv('aes-256-gcm',key,nonce);cipher.setAAD(Buffer.from(`${format}:1:${key_id}`));
  const ciphertext=Buffer.concat([cipher.update(text,'utf8'),cipher.final()]);
  return {format,key_id,nonce:nonce.toString('base64url'),tag:cipher.getAuthTag().toString('base64url'),ciphertext:ciphertext.toString('base64url'),
    wrapped_key:publicEncrypt({key:pair.publicKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},key).toString('base64url')};
}
describe('sealed envelope resource and authentication gates',()=>{
  it('accepts authenticated JSON and refuses changes to data, key, nonce, tag or AAD',()=>{
    const envelope=seal('{"value":1}');
    expect(decryptEnvelope(envelope,pair.privateKey,1000)).toEqual({value:1});
    const changed=Buffer.from(envelope.ciphertext,'base64url');changed[0]=changed[0]!^1;
    for(const mutation of [{ciphertext:changed.toString('base64url')},{wrapped_key:'AA'},{nonce:'AA'},{tag:'AA'},{key_id:'other'},{format:'other'}]) {
      expect(()=>decryptEnvelope({...envelope,...mutation},pair.privateKey,1000)).toThrow();
    }
  });
  it('rejects noncanonical encoding, excessive nesting and plaintext over the limit',()=>{
    const envelope=seal('{"value":1}');
    expect(()=>decryptEnvelope({...envelope,nonce:envelope.nonce+'='},pair.privateKey,1000)).toThrow('Noncanonical');
    expect(()=>decryptEnvelope(envelope,pair.privateKey,4)).toThrow('exceeds limit');
    expect(()=>decryptEnvelope(seal('['.repeat(65)+'0'+']'.repeat(65)),pair.privateKey,1000)).toThrow('nesting');
  });

  it('authenticates before the callback and supports bounded repeatable reads without retaining plaintext',async()=>{
    const text=JSON.stringify({value:'Игрок ⛄'.repeat(20000)}),envelope=seal(text);
    let saved:(()=>AsyncIterable<Uint8Array>)|undefined,retained:Uint8Array|undefined;
    const lengths:number[]=[];
    await withAuthenticatedEnvelopeStream(envelope,pair.privateKey,1024*1024,async read=>{
      saved=read;
      for(let pass=0;pass<2;pass++) {
        const decoder=new TextDecoder('utf-8',{fatal:true});let decoded='';
        for await(const chunk of read()) {
          if(retained)expect(retained.every(byte=>byte===0)).toBe(true);
          lengths.push(chunk.length);decoded+=decoder.decode(chunk,{stream:true});retained=chunk;
        }
        decoded+=decoder.decode();expect(decoded).toBe(text);
      }
    });
    expect(lengths.length).toBeGreaterThan(2);expect(Math.max(...lengths)).toBeLessThanOrEqual(48*1024);
    expect(retained!.every(byte=>byte===0)).toBe(true);
    await expect((async()=>{for await(const _ of saved!()){/* exhaust */}})()).rejects.toThrow('closed');
  });

  it('never exposes unauthenticated data or noncanonical/oversized ciphertext to a consumer',async()=>{
    const envelope=seal('{"players":[]}'),changed=Buffer.from(envelope.ciphertext,'base64url');changed[0]^=1;
    for(const mutation of [{ciphertext:changed.toString('base64url')},{wrapped_key:'AA'},{nonce:'AA'},{tag:'AA'},
      {key_id:'other'},{format:'other'},{nonce:envelope.nonce+'='},{ciphertext:envelope.ciphertext+'='}]) {
      const consume=vi.fn();
      await expect(withAuthenticatedEnvelopeStream({...envelope,...mutation},pair.privateKey,1000,consume)).rejects.toThrow();
      expect(consume).not.toHaveBeenCalled();
    }
    const consume=vi.fn();await expect(withAuthenticatedEnvelopeStream(envelope,pair.privateKey,4,consume)).rejects.toThrow('limit');
    expect(consume).not.toHaveBeenCalled();
  });

  it('clears an outstanding plaintext piece when a consumer aborts a read',async()=>{
    const envelope=seal('x'.repeat(100000));let retained:Uint8Array|undefined;
    await withAuthenticatedEnvelopeStream(envelope,pair.privateKey,200000,async read=>{
      for await(const chunk of read()){retained=chunk;break;}
      expect(retained!.every(byte=>byte===0)).toBe(true);
    });
  });
});

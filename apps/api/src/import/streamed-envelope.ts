import {createHash} from 'node:crypto';
import {SEALED_FILES,type SealedFileKind} from '@tof-hub/contracts';
import {boundedJsonTokens,type JsonToken} from './json-record-stream';
import {sealedEnvelopeSchema} from './sealed-envelope';
import {assertSealedSignature,sealedFileBuffer,SealedFileError} from './sealed-file';
import {BinaryPayloadReadError,type BinaryPayloadSource} from '../database/binary-payload';

interface EnvelopeHeader {format:string;version:1;key_id:string;wrapped_key:string;nonce:string;tag:string}
type EnvelopePart={kind:'field';key:string;value:unknown}|{kind:'ciphertext';bytes:Uint8Array};
const KEYS=new Set(['format','version','key_id','wrapped_key','nonce','ciphertext','tag']);
const decode=(text:string)=>{
  const bytes=Buffer.from(text,'base64url');
  if(bytes.toString('base64url')!==text)throw new SealedFileError('Noncanonical base64url');
  return bytes;
};

/** Strict flat envelope tokenizer. Its ciphertext string is never packed. */
async function* parts(payload:BinaryPayloadSource):AsyncGenerator<EnvelopePart> {
  const tokens=boundedJsonTokens(payload.read(),payload.size,{packKeys:true,packStrings:false,packNumbers:true,
    streamKeys:false,streamStrings:true,streamNumbers:false,maxDepth:2,maxPackedLength:1024});
  const seen=new Set<string>();let started=false,ended=false,key:string|undefined,string=false,value='',pending='',cipherBytes=0;
  try {
    for await(const token of tokens as AsyncIterable<JsonToken>) {
      if(!started){if(token.name!=='startObject')throw new SealedFileError('Invalid sealed envelope');started=true;continue;}
      if(ended)throw new SealedFileError('Unexpected data after envelope');
      if(token.name==='keyValue'&&!string) {
        if(!KEYS.has(token.value)||seen.has(token.value))throw new SealedFileError('Invalid or repeated envelope key');
        seen.add(token.value);key=token.value;continue;
      }
      if(token.name==='endObject'&&!string&&key===undefined){ended=true;continue;}
      if(key===undefined)throw new SealedFileError('Invalid envelope value');
      if(token.name==='startString'&&!string){string=true;value='';pending='';continue;}
      if(token.name==='stringChunk'&&string) {
        if(key==='ciphertext') {
          if(!/^[A-Za-z0-9_-]*$/.test(token.value))throw new SealedFileError('Invalid ciphertext encoding');
          const encoded=pending+token.value,complete=encoded.length-encoded.length%4;
          if(complete){const bytes=decode(encoded.slice(0,complete));cipherBytes+=bytes.length;yield {kind:'ciphertext',bytes};}
          pending=encoded.slice(complete);
        } else {value+=token.value;if(value.length>1024)throw new SealedFileError('Envelope field exceeds limit');}
        continue;
      }
      if(token.name==='endString'&&string) {
        if(key==='ciphertext') {
          if(pending){const bytes=decode(pending);cipherBytes+=bytes.length;yield {kind:'ciphertext',bytes};}
          if(!cipherBytes)throw new SealedFileError('Empty ciphertext');
        } else yield {kind:'field',key,value};
        key=undefined;string=false;continue;
      }
      if(token.name==='numberValue'&&!string&&key==='version'){yield {kind:'field',key,value:Number(token.value)};key=undefined;continue;}
      throw new SealedFileError('Invalid sealed envelope value');
    }
    if(!ended||seen.size!==KEYS.size)throw new SealedFileError('Incomplete sealed envelope');
  } finally {tokens.destroy();}
}

/** Internal, replayable encrypted source. Instances can only be produced after the complete envelope gate. */
export class StreamedEnvelope {
  private metadata?:Promise<{size:number;sha256:string}>;
  private constructor(private readonly payload:BinaryPayloadSource,readonly header:EnvelopeHeader) {}
  static async read(body:unknown,kind:SealedFileKind) {
    const source=body&&typeof body==='object'&&'size' in body&&'read' in body&&typeof body.read==='function'?body as BinaryPayloadSource:null;
    const buffer=source?null:sealedFileBuffer(body,SEALED_FILES[kind]);
    const payload:BinaryPayloadSource=source??{size:buffer!.length,read:async function*(){
      for(let i=0;i<buffer!.length;i+=16*1024)yield buffer!.subarray(i,i+16*1024);
    }};
    if(!Number.isSafeInteger(payload.size)||payload.size<1||payload.size>SEALED_FILES[kind].maxBytes)throw new SealedFileError('Import file exceeds limit');
    const prefix=Buffer.alloc(256);let prefixBytes=0;
    for await(const bytes of payload.read()) {
      const count=Math.min(256-prefixBytes,bytes.length);prefix.set(bytes.subarray(0,count),prefixBytes);prefixBytes+=count;
      if(prefixBytes>=256)break;
    }
    assertSealedSignature(new TextDecoder().decode(prefix.subarray(0,prefixBytes)),SEALED_FILES[kind].format);
    const fields:Record<string,unknown>={};
    try {
      for await(const part of parts(payload))if(part.kind==='field')fields[part.key]=part.value;
      const parsed=sealedEnvelopeSchema(kind).omit({ciphertext:true}).safeParse(fields);
      if(!parsed.success)throw new SealedFileError('Invalid sealed envelope');
      return new StreamedEnvelope(payload,parsed.data);
    } catch(error) {if(error instanceof SealedFileError||error instanceof BinaryPayloadReadError)throw error;throw new SealedFileError('The file is damaged');}
  }
  async *ciphertext():AsyncGenerator<Uint8Array> {
    for await(const part of parts(this.payload))if(part.kind==='ciphertext')yield part.bytes;
  }
  async *canonical():AsyncGenerator<Uint8Array> {
    const {format,version,key_id,wrapped_key,nonce,tag}=this.header;
    yield Buffer.from(JSON.stringify({format,version,key_id,wrapped_key,nonce}).slice(0,-1)+',"ciphertext":"');
    for await(const bytes of this.ciphertext())yield Buffer.from(Buffer.from(bytes).toString('base64url'));
    yield Buffer.from('","tag":'+JSON.stringify(tag)+'}');
  }
  canonicalMetadata() {
    return this.metadata??= (async()=>{
      let size=0;const hash=createHash('sha256');
      for await(const bytes of this.canonical()){size+=bytes.length;hash.update(bytes);}
      return {size,sha256:hash.digest('hex')};
    })();
  }
}

import {Readable} from 'node:stream';
import {parser} from 'stream-json';
import {safeJsonReviver} from '../security/json-safety';
type Token=parser.Token;
export type JsonToken=Token;

export interface JsonRecordLimits {
  maxBytes:number;
  maxItems:number;
  maxRecordBytes:number;
  maxMetadataBytes:number;
  maxDepth?:number;
}
export type JsonRecordEvent=
  |{kind:'field';key:string;value:unknown}
  |{kind:'item';index:number;value:unknown}
  |{kind:'arrayEnd';count:number};

// Cap both the tokenizer's temporary token batch and UTF-8 decoder input.
const INPUT_PART_BYTES=16*1024;
async function* strictText(source:AsyncIterable<Uint8Array>,maxBytes:number) {
  const decoder=new TextDecoder('utf-8',{fatal:true});let bytes=0;
  for await(const chunk of source) {
    bytes+=chunk.length;
    if(bytes>maxBytes)throw new Error('JSON input exceeds byte limit');
    for(let offset=0;offset<chunk.length;offset+=INPUT_PART_BYTES) {
      const text=decoder.decode(chunk.subarray(offset,offset+INPUT_PART_BYTES),{stream:true});
      if(text)yield text;
    }
  }
  const tail=decoder.decode();if(tail)yield tail;
}
export function boundedJsonTokens(source:AsyncIterable<Uint8Array>,maxBytes:number,options:parser.ParserOptions) {
  return Readable.from(strictText(source,maxBytes),{objectMode:true,highWaterMark:1}).compose(parser.asStream({
    writableHighWaterMark:1,readableHighWaterMark:16,...options,
  }));
}

type Container={value:unknown[]|Record<string,unknown>;key?:string};
/** Assemble one bounded value only; no document-wide object or profile array. */
class RecordValue {
  private readonly stack:Container[]=[];
  private bytes=0;
  value:unknown;
  done=false;
  constructor(private readonly limit:number) {}
  push(token:Token) {
    // Include an allowance per token for containers, keys and tiny properties:
    // a million empty members must not bypass the string-size limit.
    this.bytes+=16+('value' in token&&typeof token.value==='string'?Buffer.byteLength(token.value,'utf8'):0);
    if(this.bytes>this.limit)throw new Error('JSON record exceeds byte limit');
    if(token.name==='keyValue'){this.stack[this.stack.length-1].key=token.value;return;}
    if(token.name==='endObject'||token.name==='endArray') {
      this.stack.pop();this.done=this.stack.length===0;return;
    }
    let value:unknown;
    if(token.name==='startObject')value={};
    else if(token.name==='startArray')value=[];
    else if(token.name==='numberValue')value=Number(token.value);
    else if(token.name==='stringValue'||token.name==='nullValue'||token.name==='trueValue'||token.name==='falseValue')value=token.value;
    else throw new Error('Unexpected JSON token');
    const parent=this.stack[this.stack.length-1];
    if(!parent)this.value=value;
    else if(Array.isArray(parent.value))parent.value.push(value);
    else {parent.value[parent.key!]=value;parent.key=undefined;}
    if(token.name==='startObject'||token.name==='startArray')this.stack.push({value:value as Container['value']});
    else this.done=this.stack.length===0;
  }
}

/**
 * Read a root object containing one large array. Callers must finish a complete
 * validation pass before committing source data: an item can precede a syntax
 * error later in the file. AES-GCM authentication is also the caller's gate.
 */
export async function* jsonRecordStream(source:AsyncIterable<Uint8Array>,arrayKey:string,limits:JsonRecordLimits):AsyncGenerator<JsonRecordEvent> {
  for(const value of [limits.maxBytes,limits.maxItems,limits.maxRecordBytes,limits.maxMetadataBytes,limits.maxDepth??64])
    if(!Number.isSafeInteger(value)||value<1)throw new Error('Invalid JSON stream limit');
  const tokens=boundedJsonTokens(source,limits.maxBytes,{
    streamValues:false,packValues:true,maxDepth:limits.maxDepth??64,
    maxPackedLength:Math.max(limits.maxRecordBytes,limits.maxMetadataBytes),
  });
  let depth=0,key:string|undefined,value:RecordValue|undefined,count=0,metadataBytes=0;
  let started=false,ended=false,inArray=false,sawArray=false;
  const keys=new Set<string>();
  try {
    for await(const token of tokens as AsyncIterable<Token>) {
      if(token.name==='keyValue')safeJsonReviver(token.value,null);
      if(!started) {
        if(token.name!=='startObject')throw new Error('JSON root must be an object');
        started=true;depth=1;continue;
      }
      if(ended)throw new Error('Unexpected data after JSON object');
      if(depth===1&&!value) {
        if(token.name==='endObject'){ended=true;depth=0;continue;}
        if(token.name==='keyValue') {
          if(token.value.length>256||keys.size>=128||keys.has(token.value))throw new Error('Invalid or repeated JSON root key');
          keys.add(token.value);key=token.value;continue;
        }
        if(key===undefined)throw new Error('Missing JSON root key');
        if(key===arrayKey) {
          if(token.name!=='startArray')throw new Error('Expected JSON record array');
          sawArray=true;inArray=true;depth=2;continue;
        }
      }
      if(inArray&&depth===2&&!value&&token.name==='endArray') {
        inArray=false;depth=1;key=undefined;yield {kind:'arrayEnd',count};continue;
      }
      if(!value) {
        if(inArray&&count>=limits.maxItems)throw new Error('JSON record count exceeds limit');
        value=new RecordValue(inArray?limits.maxRecordBytes:limits.maxMetadataBytes);
      }
      value.push(token);
      if(token.name==='startObject'||token.name==='startArray')depth++;
      else if(token.name==='endObject'||token.name==='endArray')depth--;
      if(value.done) {
        const result=value.value;value=undefined;
        if(inArray)yield {kind:'item',index:count++,value:result};
        else {
          metadataBytes+=Buffer.byteLength(JSON.stringify(result),'utf8')+Buffer.byteLength(key!,'utf8');
          if(metadataBytes>limits.maxMetadataBytes)throw new Error('JSON metadata exceeds byte limit');
          yield {kind:'field',key:key!,value:result};key=undefined;
        }
      }
    }
    if(!ended||!sawArray||value||inArray)throw new Error('Incomplete JSON record document');
  } finally {tokens.destroy();}
}

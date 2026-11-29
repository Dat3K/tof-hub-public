// PostgreSQL and its driver can hold several copies of a bytea parameter or result.
// Keep each operation small even when the application accepts a much larger file.
export const DATABASE_BINARY_PART_BYTES = 1024 * 1024;
export const DATABASE_BINARY_TRANSACTION_TIMEOUT_MS = 60_000;
export interface BinaryPayloadSource {size:number;read:()=>AsyncIterable<Uint8Array>}
/** A transport/storage failure is retryable, unlike malformed uploaded JSON. */
export class BinaryPayloadReadError extends Error {
  constructor(){super('Missing or invalid binary payload part');this.name='BinaryPayloadReadError';}
}
export function binaryPayloadSource(size:number,read:(part:number,offset:number,length:number)=>Promise<Uint8Array|null|undefined>):BinaryPayloadSource {
  if(!Number.isSafeInteger(size)||size<0)throw new BinaryPayloadReadError();
  return {size,read:async function*(){
    for(let offset=0;offset<size;offset+=DATABASE_BINARY_PART_BYTES) {
      const length=Math.min(DATABASE_BINARY_PART_BYTES,size-offset);let bytes:Uint8Array|null|undefined;
      try {bytes=await read(offset/DATABASE_BINARY_PART_BYTES,offset,length);}catch {throw new BinaryPayloadReadError();}
      if(bytes?.length!==length)throw new BinaryPayloadReadError();
      yield bytes;
    }
  }};
}

export function* binaryPayloadParts(payload: Uint8Array) {
  for (let offset = 0; offset < payload.length; offset += DATABASE_BINARY_PART_BYTES) {
    yield {part: offset / DATABASE_BINARY_PART_BYTES, bytes: new Uint8Array(payload.subarray(offset, offset + DATABASE_BINARY_PART_BYTES))};
  }
}

/** Bounded, independent buffers for a replayable source of a known byte length. */
export async function* binaryStreamParts(source:AsyncIterable<Uint8Array>,size:number,partBytes=DATABASE_BINARY_PART_BYTES) {
  if(!Number.isSafeInteger(size)||size<0||!Number.isSafeInteger(partBytes)||partBytes<1)throw new Error('Invalid binary stream size');
  let written=0,used=0,part=0,buffer=Buffer.allocUnsafe(Math.min(size,partBytes));
  for await(const bytes of source) {
    if(written+bytes.length>size)throw new Error('Binary stream exceeds its declared size');
    for(let offset=0;offset<bytes.length;) {
      const count=Math.min(buffer.length-used,bytes.length-offset);
      buffer.set(bytes.subarray(offset,offset+count),used);used+=count;written+=count;offset+=count;
      if(used===buffer.length) {
        yield {part:part++,bytes:new Uint8Array(buffer.buffer,buffer.byteOffset,buffer.length)};
        used=0;buffer=Buffer.allocUnsafe(Math.min(size-written,partBytes));
      }
    }
  }
  if(written!==size)throw new Error('Incomplete binary stream');
}

export async function readBinaryPayload(
  size: number,
  read: (part: number, offset: number, length: number) => Promise<Uint8Array | null | undefined>,
): Promise<Buffer> {
  const payload = Buffer.allocUnsafe(size);
  let offset=0;
  for await(const bytes of binaryPayloadSource(size,read).read()){payload.set(bytes,offset);offset+=bytes.length;}
  return payload;
}

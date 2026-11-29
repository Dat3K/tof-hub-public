// @vitest-environment node
import {describe,expect,it} from 'vitest';
import {binaryPayloadSource,binaryStreamParts,BinaryPayloadReadError,DATABASE_BINARY_PART_BYTES} from './binary-payload';

describe('Bounded binary sources',()=>{
  it('reads a known byte length repeatedly with bounded offsets and preserves read failures',async()=>{
    const calls:number[][]=[],source=binaryPayloadSource(DATABASE_BINARY_PART_BYTES+3,async(part,offset,length)=>{
      calls.push([part,offset,length]);return Buffer.alloc(length,part);
    });
    for(let pass=0;pass<2;pass++) {
      let count=0;for await(const bytes of source.read()){expect(bytes.every(byte=>byte===count)).toBe(true);count++;}
      expect(count).toBe(2);
    }
    expect(calls).toEqual([[0,0,DATABASE_BINARY_PART_BYTES],[1,DATABASE_BINARY_PART_BYTES,3],
      [0,0,DATABASE_BINARY_PART_BYTES],[1,DATABASE_BINARY_PART_BYTES,3]]);
    for(const read of [async()=>null,async()=>Buffer.alloc(2),async()=>{throw Error('private driver message');}]) {
      await expect((async()=>{for await(const _ of binaryPayloadSource(3,read).read()){/* exhaust */}})()).rejects.toBeInstanceOf(BinaryPayloadReadError);
    }
  });

  it('repackages uneven input into independent bounded parts and refuses size mismatches',async()=>{
    async function* source(){yield Buffer.from('a');yield Buffer.from('bcdefgh');yield Buffer.from('ij');}
    const chunks=[];for await(const part of binaryStreamParts(source(),10,3))chunks.push(part);
    expect(chunks.map(row=>[row.part,Buffer.from(row.bytes).toString()])).toEqual([[0,'abc'],[1,'def'],[2,'ghi'],[3,'j']]);
    for(const size of [9,11])await expect((async()=>{for await(const _ of binaryStreamParts(source(),size,3)){/* exhaust */}})()).rejects.toThrow();
  });
});

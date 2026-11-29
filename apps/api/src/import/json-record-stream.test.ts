// @vitest-environment node
import {describe,expect,it} from 'vitest';
import {jsonRecordStream,type JsonRecordEvent,type JsonRecordLimits} from './json-record-stream';

const limits:JsonRecordLimits={maxBytes:1024*1024,maxItems:100,maxRecordBytes:32*1024,maxMetadataBytes:1024,maxDepth:64};
async function* bytes(text:string,part=7) {
  const input=Buffer.from(text);for(let offset=0;offset<input.length;offset+=part)yield input.subarray(offset,offset+part);
}
async function collect(text:string,options=limits,part=7) {
  const events:JsonRecordEvent[]=[];
  for await(const event of jsonRecordStream(bytes(text,part),'players',options))events.push(event);
  return events;
}

describe('Bounded JSON record stream',()=>{
  it.each([1,2,7,16*1024])('reads each profile and surrounding metadata across %i-byte UTF-8 boundaries',async part=>{
    const players=[null,42,'Русский ⛄ \\"',true,{name:'Игрок',nested:[{value:'{ [ } ]'}]},[]];
    const document={version:1,players,observer:{uid:null},extra:'tail'};
    const events=await collect(JSON.stringify(document),limits,part);
    expect(events.filter(event=>event.kind==='item').map(event=>event.value)).toEqual(players);
    expect(events.filter(event=>event.kind==='field')).toEqual([
      {kind:'field',key:'version',value:1},{kind:'field',key:'observer',value:{uid:null}},{kind:'field',key:'extra',value:'tail'},
    ]);
    expect(events.filter(event=>event.kind==='arrayEnd')).toEqual([{kind:'arrayEnd',count:players.length}]);
  });

  it.each(['{"players":[{"ok":1}],"tail":', '{"players":[1,]}', '{"players":[1]}{}',
    '{"players":[] /*comment*/}', '{"players":[] ,"players":[]}', '{"players":null}', '[]', '{}'])
  ('refuses an incomplete, ambiguous or invalid document: %s',async document=>{
    await expect(collect(document)).rejects.toThrow();
  });

  it.each(['__proto__','constructor','prototype'])('rejects decoded unsafe keys including inside records: %s',async key=>{
    const escaped=key.replace(key[0],'\\u'+key.charCodeAt(0).toString(16).padStart(4,'0'));
    await expect(collect(`{"players":[{"${escaped}":{}}]}`)).rejects.toThrow('Unsafe JSON key');
  });

  it('bounds total bytes, nesting, each profile, tiny-property growth, metadata and item count',async()=>{
    await expect(collect('{"players":[1,2]}',{...limits,maxItems:1})).rejects.toThrow('count');
    await expect(collect('{"players":["'+ 'x'.repeat(1500)+'"]}',{...limits,maxBytes:1000})).rejects.toThrow('byte limit');
    await expect(collect('{"players":["'+ 'x'.repeat(1500)+'"]}',{...limits,maxRecordBytes:1000,maxMetadataBytes:1000})).rejects.toThrow();
    await expect(collect(JSON.stringify({players:[Object.fromEntries(Array.from({length:100},(_,i)=>[String(i),0]))]}),
      {...limits,maxRecordBytes:1000})).rejects.toThrow('record');
    await expect(collect(JSON.stringify({players:[],first:'x'.repeat(600),second:'x'.repeat(600)}))).rejects.toThrow('metadata');
    await expect(collect('{"players":['+'['.repeat(64)+'0'+']'.repeat(64)+']}')).rejects.toThrow();
  });

  it('refuses invalid UTF-8 instead of silently replacing a damaged character',async()=>{
    async function* damaged(){yield Buffer.concat([Buffer.from('{"players":["'),Buffer.from([0xc3,0x28]),Buffer.from('"]}')]);}
    await expect((async()=>{for await(const _ of jsonRecordStream(damaged(),'players',limits)){/* exhaust validation */}})()).rejects.toThrow();
  });

  it('closes the input when a consumer stops early',async()=>{
    let closed=false;
    async function* input(){try{for(let i=0;i<10000;i++)yield Buffer.from(i===0?'{"players":[{}':',{}');}finally{closed=true;}}
    for await(const event of jsonRecordStream(input(),'players',{...limits,maxItems:10000}))if(event.kind==='item')break;
    for(let i=0;i<10&&!closed;i++)await new Promise(resolve=>setImmediate(resolve));
    expect(closed).toBe(true);
  });
});

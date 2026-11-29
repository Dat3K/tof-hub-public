import {afterEach,expect,it,vi} from 'vitest';
import {QUEUE_DELIVERY_PROTOCOL,type QueueJob} from '@tof-hub/contracts';
import {runQueued} from './client';

afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});

it('keeps polling the accepted job through API maintenance and retries its private result without posting the file again',async()=>{
  vi.useFakeTimers();let polls=0,deliveries=0;
  const job={id:'319d693a-2d99-40c1-8a21-2ad943962142',kind:'build-import',state:'processing'} as QueueJob;
  const fetcher=vi.fn(async(input:RequestInfo|URL)=>{
    const url=String(input);
    if(url==='/submit')return Response.json(job);
    if(url.endsWith('/delivery/ack'))return new Response(null,{status:204});
    if(url.endsWith('/delivery')) {
      if(++deliveries===1)throw new TypeError('Connection reset while reading response');
      return Response.json({protocol:QUEUE_DELIVERY_PROTOCOL,data:{card:'received'},receipt:'a'.repeat(64)});
    }
    if(++polls===1)return Response.json({code:'MAINTENANCE'},{status:503});
    return Response.json({...job,state:'complete',deliveryAvailable:true});
  });
  vi.stubGlobal('fetch',fetcher);
  const result=runQueued('/submit',{body:'encrypted fixture'});
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await result).toEqual({card:'received'});
  expect(fetcher.mock.calls.filter(([url])=>url==='/submit')).toHaveLength(1);
  expect(deliveries).toBe(2);
  expect(fetcher.mock.calls.some(([url])=>String(url).endsWith('/delivery/ack'))).toBe(true);
});

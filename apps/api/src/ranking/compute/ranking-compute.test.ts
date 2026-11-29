import {afterEach,describe,expect,it,vi} from 'vitest';
import {createServer,type Server} from 'node:http';
import {once} from 'node:events';
import {RankingComputeClient,computeEndpoint} from './ranking-compute-client';
import {RankingComputeController} from './ranking-compute.controller';
import {COMPUTE_PROTOCOL,computeVersionKey} from './compute-contract';
import {ComputeLimiter} from './compute-limiter';
import {RankingService} from '../ranking.service';

const version={consumer:'worker',release:'test-release',fingerprint:'a'.repeat(64),
  generation:'a3d96c1f-f0dd-467e-9299-2ed6ff8dbd68',revision:'3',coreRevision:'2'};
const query={track:'all',role:'dps' as const,limit:50};
let server:Server|undefined,client:RankingComputeClient|undefined;
afterEach(async()=>{client?.onModuleDestroy();if(server){server.closeAllConnections();await new Promise<void>(resolve=>server!.close(()=>resolve()));}server=undefined;client=undefined;vi.unstubAllEnvs();});

describe('private ranking compute',()=>{
  it('rejects public destinations and versions from another node/generation',()=>{
    for(const value of ['http://example.com','http://8.8.8.8','https://10.0.0.1','http://10.0.0.1/path','http://user:pass@10.0.0.1'])expect(()=>computeEndpoint(value)).toThrow();
    expect(computeEndpoint('http://10.203.71.2:7102').port).toBe('7102');
    expect(computeVersionKey(version)).not.toBe(computeVersionKey({...version,consumer:'primary'}));
    expect(computeVersionKey(version)).not.toBe(computeVersionKey({...version,revision:'4'}));
  });
  it('holds bounded capacity until actual work finishes and recovers after a failure',async()=>{
    const limiter=new ComputeLimiter(1);let release!:()=>void;
    const pending=limiter.run(()=>new Promise<void>(resolve=>{release=resolve;}));
    await expect(limiter.run(async()=>1)).rejects.toThrow();
    expect(limiter.running).toBe(1);release();await pending;
    await expect(limiter.run(async()=>{throw new Error('sql');})).rejects.toThrow('sql');
    expect(await limiter.run(async()=>2)).toBe(2);
  });
  it('requires explicit enablement, service authentication and a live supported query',async()=>{
    const ranking={computeBoard:vi.fn(async()=>({result:{available:true,entries:[]}}))};
    const controller=new RankingComputeController(ranking as never);
    expect(()=>controller.version('x')).toThrow();
    vi.stubEnv('RANKING_COMPUTE_SERVER_ENABLED','true');vi.stubEnv('RANKING_COMPUTE_SECRET','s'.repeat(32));
    expect(()=>controller.version('wrong')).toThrow();
    expect(()=>controller.board({protocol:COMPUTE_PROTOCOL,board:'players',query:{track:'all',dataset:'private'},expectedVersion:version,deadline:Date.now()+1000},'s'.repeat(32))).toThrow();
    expect(ranking.computeBoard).not.toHaveBeenCalled();
  });
  it('refuses a snapshot older than the required revision before executing a query',async()=>{
    const local={enabled:true,versionedSnapshot:vi.fn(async(work:(tx:unknown,v:typeof version)=>unknown)=>work({},version))};
    const ranking=new RankingService(null,null,null,null,local as never);
    await expect(ranking.computeBoard('players',query,{...version,revision:'4'})).rejects.toThrow('Compute snapshot changed');
    expect(local.versionedSnapshot).toHaveBeenCalledOnce();
  });
  it('coalesces matching reads and rejects wrong versions without repeated retries',async()=>{
    vi.stubEnv('RANKING_REMOTE_COMPUTE_ENABLED','true');vi.stubEnv('RANKING_COMPUTE_SECRET','s'.repeat(32));vi.stubEnv('APP_RELEASE',version.release);
    let calls=0,bad=false;
    server=createServer((req,res)=>{
      expect(req.headers['x-tof-compute-key']).toBe('s'.repeat(32));
      calls++;req.resume();req.on('end',()=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({protocol:COMPUTE_PROTOCOL,board:'players',version:bad?{...version,revision:'2'}:version,result:{available:true,entries:[],total:0}}));});
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const address=server.address() as {port:number};vi.stubEnv('RANKING_COMPUTE_ORIGIN',`http://127.0.0.1:${address.port}`);
    client=new RankingComputeClient({expectedFingerprint:version.fingerprint} as never);
    const [a,b]=await Promise.all([client.compute('players',query,version),client.compute('players',query,version)]);
    expect(a?.result.total).toBe(0);expect(b).toEqual(a);expect(calls).toBe(1);
    bad=true;expect(await client.compute('players',query,version)).toBeNull();
    expect(await client.compute('players',query,version)).toBeNull();expect(calls).toBe(2);
    expect(client.getMetrics()).toMatchObject({circuitOpen:true,failures:1});
  });
});

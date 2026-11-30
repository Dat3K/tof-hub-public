import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {RankingGatewayService} from './ranking-gateway.service';
import {RankingCacheService} from '../cache/ranking-cache.service';
import {COMPUTE_PROTOCOL,type ComputeResponse} from './compute-contract';
vi.mock('../../players/scoring-catalog',()=>({loadScoringCatalog:()=>({allowedStats:{helmet:[]}})}));
const version={consumer:'worker',release:'test',fingerprint:'a'.repeat(64),generation:'a3d96c1f-f0dd-467e-9299-2ed6ff8dbd68',revision:'3',coreRevision:'2',pioneerRevision:'0',completionRevision:'0'};
const query={role:'dps' as const,track:'all',limit:50};
describe('gateway cache and fallback',()=>{
  beforeEach(()=>{vi.stubEnv('RANKING_COMPUTE_ROLE','gateway');vi.stubEnv('APP_RELEASE','test');vi.stubEnv('PROJECTION_CONSUMER_ID','primary');});
  afterEach(()=>vi.unstubAllEnvs());
  function setup() {
    const authority={consumer:version.consumer,generation:version.generation,fingerprint:version.fingerprint,coreRevision:'2',pioneerRevision:'0',completionRevision:'0'};
    const core={$queryRaw:vi.fn(async()=>[{...authority}])};
    const values=new Map<string,string|Buffer>();
    const cache=new RankingCacheService(core as never);
    Object.assign(cache,{isConnected:true,redis:{getBuffer:vi.fn(async(key:string)=>values.has(key)?Buffer.from(values.get(key)!):null),
      set:vi.fn(async(key:string,value:string|Buffer)=>{values.set(key,value);}),info:vi.fn(async()=> 'used_memory:100\r\nmaxmemory:67108864\r\n')}});
    const client={version:vi.fn(async()=>({...version})),compute:vi.fn(async()=>({protocol:COMPUTE_PROTOCOL,board:'players',version,result:{available:true,entries:[],total:1}}))};
    const localVersion={...version,consumer:'primary'};
    const local={enabled:true,expectedFingerprint:version.fingerprint,versionedSnapshot:vi.fn(async(work:(_tx:unknown,v:typeof version)=>unknown)=>work({},localVersion)),revision:vi.fn(async()=>`local:${version.generation}:3:${localVersion.coreRevision}`)};
    const gateway=new RankingGatewayService(cache,client as never,core as never,local as never);
    const fallback=vi.fn(async():Promise<ComputeResponse>=>({protocol:COMPUTE_PROTOCOL,board:'players',version:{...localVersion},result:{available:true,entries:[],total:2}}));
    return {authority,core,cache,client,local,localVersion,gateway,fallback};
  }
  it('serves a HIT without a remote probe, remote calculation or projection query',async()=>{
    const x=setup();
    expect((await x.gateway.read('players',query,x.fallback))?.total).toBe(1);
    expect((await x.gateway.read('players',query,x.fallback))?.total).toBe(1);
    expect(x.client.version).toHaveBeenCalledOnce();expect(x.client.compute).toHaveBeenCalledOnce();
    expect(x.local.versionedSnapshot).not.toHaveBeenCalled();expect(x.fallback).not.toHaveBeenCalled();
  });
  it('never computes on primary when secondary-only mode loses the peer',async()=>{
    vi.stubEnv('RANKING_SECONDARY_ONLY','true');
    const x=setup();x.client.compute.mockResolvedValue(null as never);
    await expect(x.gateway.read('players',query,x.fallback)).rejects.toThrow('Secondary ranking compute is unavailable');
    expect(x.local.versionedSnapshot).not.toHaveBeenCalled();expect(x.fallback).not.toHaveBeenCalled();
  });
  it('keeps serving a validated cache HIT in secondary-only mode without calculating locally',async()=>{
    vi.stubEnv('RANKING_SECONDARY_ONLY','true');
    const x=setup();await x.gateway.read('players',query,x.fallback);x.client.compute.mockResolvedValue(null as never);
    expect((await x.gateway.read('players',query,x.fallback))?.total).toBe(1);
    expect(x.client.compute).toHaveBeenCalledOnce();expect(x.fallback).not.toHaveBeenCalled();
    x.authority.coreRevision='4';
    await expect(x.gateway.read('players',query,x.fallback)).rejects.toThrow('Secondary ranking compute is unavailable');
    expect(x.fallback).not.toHaveBeenCalled();
  });
  it('cannot reuse an old source version after an import; requires caught-up fallback',async()=>{
    const x=setup();await x.gateway.read('players',query,x.fallback);x.authority.coreRevision='4';
    await expect(x.gateway.read('players',query,x.fallback)).rejects.toThrow('Local ranking is catching up');
    expect(x.fallback).toHaveBeenCalledWith(expect.objectContaining({coreRevision:'4'}));
    x.localVersion.coreRevision='4';
    expect((await x.gateway.read('players',query,x.fallback))?.total).toBe(2);
  });
  it('does not probe the secondary on a local cache HIT after authoritative failover',async()=>{
    const x=setup();x.authority.consumer='primary';
    await x.gateway.read('players',query,x.fallback);await x.gateway.read('players',query,x.fallback);
    expect(x.client.version).not.toHaveBeenCalled();expect(x.client.compute).not.toHaveBeenCalled();expect(x.fallback).toHaveBeenCalledOnce();
  });
  it('never falls back to primary calculations for a failed background warmup',async()=>{
    const x=setup();x.client.compute.mockResolvedValue(null as never);
    await expect(x.gateway.warm('players',query,version)).rejects.toThrow();
    expect(x.local.versionedSnapshot).not.toHaveBeenCalled();expect(x.fallback).not.toHaveBeenCalled();
  });
  it('invalidates a partial cached snapshot when an import completes without another source change',async()=>{
    const x=setup();await x.gateway.read('players',query,x.fallback);
    x.authority.completionRevision='1';x.localVersion.completionRevision='1';
    expect((await x.gateway.read('players',query,x.fallback))?.total).toBe(2);
    expect(x.fallback).toHaveBeenCalledOnce();
  });
  it('stores an advancing compute response under its actual published version',async()=>{
    const x=setup();x.client.compute.mockResolvedValue({protocol:COMPUTE_PROTOCOL,board:'players',version:{...version,revision:'4'},result:{available:true,entries:[],total:1}});
    await x.gateway.read('players',query,x.fallback);await x.gateway.read('players',query,x.fallback);
    expect(x.client.compute).toHaveBeenCalledOnce();
  });
});

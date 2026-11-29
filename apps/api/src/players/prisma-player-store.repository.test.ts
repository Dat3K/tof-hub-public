import {describe,expect,it,vi} from 'vitest';
import {PrismaPlayerStoreRepository} from './prisma-player-store.repository';

describe('ranking revision publication',()=>{
  const oldScore={track:'Frost',region:'EU',buildId:null,score:80,maxScore:100,sourceTrack:null,gearIds:['gear']};
  function client(previous:typeof oldScore[]=[oldScore]) {
    return {
      $executeRaw:vi.fn(async()=>1),
      playerScore:{findFirst:vi.fn(async()=>null),findMany:vi.fn(async()=>previous),
        deleteMany:vi.fn(async()=>({count:previous.length})),createMany:vi.fn(async()=>({count:1}))},
      gearItem:{deleteMany:vi.fn(async()=>({count:1}))},
    };
  }

  it('publishes removal of the last scores but leaves an already empty set unchanged',async()=>{
    const db=client(),repository=new PrismaPlayerStoreRepository(db as never);
    await repository.savePlayerScores('player','EU',null,[]);
    expect(db.playerScore.deleteMany).toHaveBeenCalledWith({where:{playerId:'player'}});
    expect(db.playerScore.createMany).not.toHaveBeenCalled();
    expect(db.$executeRaw).toHaveBeenCalledOnce();
    db.playerScore.findMany.mockResolvedValue([]);
    await repository.savePlayerScores('player','EU',null,[]);
    expect(db.$executeRaw).toHaveBeenCalledOnce();
  });

  it('publishes once after all writes in a transaction and skips read-only transactions',async()=>{
    const tx=client();
    const db={$transaction:vi.fn(async(work:(value:typeof tx)=>Promise<unknown>)=>work(tx))};
    const repository=new PrismaPlayerStoreRepository(db as never);
    await repository.transaction(async store=>{
      await store.deleteGear(['gear']);
      await store.savePlayerScores('player','EU',null,[]);
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });
    expect(tx.$executeRaw).toHaveBeenCalledOnce();
    await repository.transaction(async()=>{});
    expect(tx.$executeRaw).toHaveBeenCalledOnce();
  });

  it('rejects failed publication so the caller cannot commit a successful-looking write',async()=>{
    const tx=client();
    tx.$executeRaw.mockRejectedValue(new Error('revision write failed'));
    const db={$transaction:async(work:(value:typeof tx)=>Promise<unknown>)=>work(tx)};
    const repository=new PrismaPlayerStoreRepository(db as never);
    await expect(repository.transaction(store=>store.savePlayerScores('player','EU',null,[]))).rejects.toThrow('revision write failed');
    await expect(new PrismaPlayerStoreRepository(tx as never).bumpRankingRevision()).rejects.toThrow('revision write failed');
  });
});

// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {PrismaClient} from '@prisma/client';
import {PrismaPg} from '@prisma/adapter-pg';
import {describe,expect,it} from 'vitest';
import {createPrismaPool} from '../../database/prisma-pool';
import {PostgresWishRepository} from '../adapters/postgres-wish-repository';
import {migrateWishAccess} from '../wish-access-migration';
import {WishAccessService} from '../wish-access.service';

const url=process.env.TOF_HUB_TEST_DATABASE_URL;
describe.skipIf(!url)('private Wish grants in Core',()=>{
  it('preserves legacy access, shares changes across processes and rolls back profile/grants together',async()=>{
    if(!/^postgres(?:ql)?:\/\//.test(url!)||!new URL(url!).pathname.endsWith('_test'))throw new Error('Disposable *_test database required');
    const pool=createPrismaPool(url!,{max:4}),prisma=new PrismaClient({adapter:new PrismaPg(pool)});
    const parent=path.resolve(__dirname,'../../../../../ignore/wish-access-check');fs.mkdirSync(parent,{recursive:true});
    const directory=fs.mkdtempSync(path.join(parent,'ledger-')),file=path.join(directory,'legacy.json');
    const id='import-'+randomUUID().replaceAll('-',''),atomicId='import-'+randomUUID().replaceAll('-','');
    const original=await prisma.wishAccessState.findUniqueOrThrow({where:{singleton:true}});
    // Never reset a ledger containing another test's grants.
    if(await prisma.wishAccessGrant.count())throw new Error('Wish grant regression requires an empty disposable ledger');
    try {
      await prisma.wishAccessState.update({where:{singleton:true},data:{ready:false}});
      await expect(new WishAccessService(file,prisma).onModuleInit()).rejects.toThrow('migration');
      const legacy=new WishAccessService(file),token=(await legacy.grantImporterAccess(id,'192.0.2.1'))!;
      const source=fs.readFileSync(file);
      expect((await migrateWishAccess(prisma,file)).alreadyInitialized).toBe(false);
      expect(fs.readFileSync(file)).toEqual(source);
      const api=new WishAccessService(file,prisma),worker=new WishAccessService(file,prisma);
      expect(await api.checkToken(id,token)).toBe(true);
      const [first,second]=await Promise.all([api.issueDeviceToken(id,'api'),worker.issueDeviceToken(id,'worker')]);
      expect(await worker.checkToken(id,first)).toBe(true);
      expect(await api.checkToken(id,second)).toBe(true);
      await Promise.all([api.checkAccess(id,{token:first,ip:'192.0.2.2'}),worker.checkAccess(id,{token:second,ip:'192.0.2.3'})]);
      expect(await api.checkAccess(id,{ip:'192.0.2.2'})).toBe(true);
      expect(await worker.checkAccess(id,{ip:'192.0.2.3'})).toBe(true);
      await worker.revokeToken(id,first);
      expect(await api.checkToken(id,first)).toBe(false);
      expect(await api.clearIps(id,first)).toBe(false);
      expect(await worker.clearIps(id,second)).toBe(true);
      expect(await api.checkAccess(id,{ip:'192.0.2.1'})).toBe(false);
      expect((await migrateWishAccess(prisma,file)).alreadyInitialized).toBe(true);
      expect(await api.checkToken(id,first)).toBe(false); // A retry must not resurrect revoked file grants.
      await expect(prisma.$transaction(async tx=>{
        const now=new Date().toISOString();
        await new PostgresWishRepository(tx).saveProfile({id:atomicId,uid:'wish-grant-fixture',name:'Fixture',
          isDefault:false,isDemo:true,region:'fixture',server:'fixture',createdAt:now,updatedAt:now});
        await worker.scoped(tx).grantImporterAccess(atomicId,'192.0.2.4');
        throw new Error('rollback-fixture');
      })).rejects.toThrow('rollback-fixture');
      expect(await prisma.wishProfile.findUnique({where:{id:atomicId}})).toBeNull();
      expect(await api.hasGrants(atomicId)).toBe(false);
      expect(fs.readFileSync(file)).toEqual(source);
    } finally {
      await prisma.wishAccessGrant.deleteMany({where:{profileId:{in:[id,atomicId]}}});
      await prisma.wishAccessState.update({where:{singleton:true},data:original});
      await prisma.$disconnect();await pool.end();fs.rmSync(directory,{recursive:true,force:true});
    }
  });
});

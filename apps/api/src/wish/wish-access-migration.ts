import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {Prisma,type PrismaClient} from '@prisma/client';
import {readLegacyWishGrants} from './wish-access-data';

function fileHash(file:string) {
  if(!fs.existsSync(file))return null;
  const descriptor=fs.openSync(file,'r'),buffer=Buffer.allocUnsafe(65536),hash=createHash('sha256');
  try{for(;;){const bytes=fs.readSync(descriptor,buffer);if(!bytes)break;hash.update(buffer.subarray(0,bytes));}}
  finally{fs.closeSync(descriptor);}
  return hash.digest('hex');
}

/** Run only with old API/workers stopped. Never overwrite an initialized ledger. */
export async function migrateWishAccess(prisma:PrismaClient,file:string) {
  const initialized=await prisma.wishAccessState.findUnique({where:{singleton:true}});
  if(initialized?.ready)return {wishAccessReady:true,alreadyInitialized:true,profiles:initialized.importedProfiles};
  const sourceHash=fileHash(file),rows=readLegacyWishGrants(file);
  if(sourceHash===null&&await prisma.wishProfile.count({where:{id:{startsWith:'import-'}}})) {
    throw new Error('Existing imported histories require their original Wish access file');
  }
  return prisma.$transaction(async tx=>{
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(734928)`;
    const state=await tx.wishAccessState.findUniqueOrThrow({where:{singleton:true}});
    if(state.ready)return {wishAccessReady:true,alreadyInitialized:true,profiles:state.importedProfiles};
    if(await tx.wishAccessGrant.count())throw new Error('Uninitialized Wish grants must be reviewed before migration');
    const entries=[...rows];
    for(let offset=0;offset<entries.length;offset+=200)await tx.wishAccessGrant.createMany({data:entries.slice(offset,offset+200)
      .map(([profileId,grants])=>({profileId,grants:grants as unknown as Prisma.InputJsonValue}))});
    const stored=await tx.wishAccessGrant.findMany();
    if(stored.length!==rows.size||stored.some(row=>!isDeepStrictEqual(row.grants,rows.get(row.profileId))))throw new Error('Wish grants verification failed');
    if(fileHash(file)!==sourceHash)throw new Error('Wish access source changed during migration');
    await tx.$executeRaw`UPDATE wish_access_state SET ready=true,source_sha256=${sourceHash},imported_profiles=${rows.size},initialized_at=clock_timestamp() WHERE singleton`;
    return {wishAccessReady:true,alreadyInitialized:false,profiles:rows.size,sourceSha256:sourceHash};
  },{timeout:120_000,maxWait:5_000});
}

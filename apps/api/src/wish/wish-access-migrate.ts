import path from 'node:path';
import {PrismaClient} from '@prisma/client';
import {PrismaPg} from '@prisma/adapter-pg';
import {createPrismaPool} from '../database/prisma-pool';
import {migrateWishAccess} from './wish-access-migration';

async function main() {
  if(process.argv[2]==='--contract') {console.log(JSON.stringify({protocol:'tof-wish-access-v1',backend:'core-postgres'}));return;}
  if(process.argv.length>2||!process.env.DATABASE_URL)throw new Error('Use the owner migration environment');
  const pool=createPrismaPool(process.env.DATABASE_URL,{max:1,statement_timeout:30_000,connectionTimeoutMillis:5_000});
  const prisma=new PrismaClient({adapter:new PrismaPg(pool)});
  try{console.log(JSON.stringify(await migrateWishAccess(prisma,process.env.WISH_ACCESS_PATH??path.resolve('.data/wish-access.json'))));}
  finally{await prisma.$disconnect();await pool.end();}
}
void main().catch(()=>{console.error('Wish access migration failed; original grants were retained.');process.exitCode=1;});

import {statfs} from 'node:fs/promises';
import type {PrismaClient} from '@prisma/client';

export class ProjectionBudgetExceeded extends Error {
  constructor(){super('Local projection is paused by its disk budget');this.name='ProjectionBudgetExceeded';}
}

/** The path must be a mount on the PostgreSQL data filesystem, not tmpfs. */
export class ProjectionBudget {
  constructor(private readonly prisma:PrismaClient,private readonly path:string,
    private readonly minimumFreeBytes:number,private readonly maximumSchemaBytes:number) {}
  async check() {
    const [disk,rows]=await Promise.all([
      statfs(this.path,{bigint:true}),
      this.prisma.$queryRaw<{bytes:bigint}[]>`SELECT coalesce(sum(pg_total_relation_size(c.oid)),0)::bigint AS bytes
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='ranking' AND c.relkind='r'`,
    ]);
    const free=disk.bavail*disk.bsize,used=rows[0].bytes;
    // Keep a bounded per-player publication allowance inside the schema cap.
    if(free<BigInt(this.minimumFreeBytes)||used+32n*1024n*1024n>BigInt(this.maximumSchemaBytes))throw new ProjectionBudgetExceeded();
    return {freeBytes:free.toString(),schemaBytes:used.toString()};
  }
}

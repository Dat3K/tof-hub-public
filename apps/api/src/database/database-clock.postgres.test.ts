// @vitest-environment node
import {describe,expect,it,vi} from 'vitest';
import {createDatabase} from './database.module';

const url=process.env.TOF_HUB_TEST_DATABASE_URL;
describe.skipIf(!url)('Prisma database clock contract',()=>{
  it('uses UTC and round-trips an explicit instant without changing its epoch',async()=>{
    const configured=new URL(url!);
    configured.searchParams.set('options','-c timezone=Pacific/Auckland -c application_name=clock-contract');
    vi.stubEnv('WISH_DB_DRIVER','postgres');vi.stubEnv('DATABASE_URL',configured.toString());
    const database=createDatabase()!;
    try {
      const expected=new Date('2026-10-25T01:30:00.000Z');
      const [row]=await database.prisma.$queryRaw<{zone:string;application:string;instant:Date;epoch:unknown}[]>`
        SELECT current_setting('TimeZone') AS zone,current_setting('application_name') AS application,${expected}::timestamptz AS instant,
          extract(epoch FROM ${expected}::timestamptz) AS epoch`;
      expect(row.zone).toBe('UTC');
      expect(row.application).toBe('clock-contract');
      expect(row.instant.getTime()).toBe(expected.getTime());
      expect(Number(row.epoch)*1000).toBe(expected.getTime());
    } finally {await database.close();vi.unstubAllEnvs();}
  });
});

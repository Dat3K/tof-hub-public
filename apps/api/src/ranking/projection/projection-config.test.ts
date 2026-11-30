import {expect,it} from 'vitest';
import {projectionConfig} from './projection-config';
it('refuses primary gateway calculation before opening a database connection',()=>{
  expect(()=>projectionConfig({RANKING_COMPUTE_ROLE:'gateway'})).toThrow('Primary gateway projection calculation is disabled');
  expect(projectionConfig({RANKING_COMPUTE_ROLE:'compute',PROJECTION_CONSUMER_ID:'worker',DATABASE_URL:'postgresql://fixture'}).consumerId).toBe('worker');
  expect(projectionConfig({RANKING_COMPUTE_ROLE:'gateway',PROJECTION_ALLOW_PRIMARY:'true',PROJECTION_CONSUMER_ID:'primary',DATABASE_URL:'postgresql://fixture'}).consumerId).toBe('primary');
});

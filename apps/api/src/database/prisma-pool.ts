import {Pool,type PoolConfig} from 'pg';

/** adapter-pg treats timestamptz offsets as UTC; enforce that session contract. */
export function createPrismaPool(connectionString:string,config:Omit<PoolConfig,'connectionString'>={}) {
  const url=new URL(connectionString);
  // node-postgres gives URL options precedence over config.options. Preserve
  // other session flags, then append UTC so a caller's timezone cannot undo it.
  const supplied=url.searchParams.get('options')??config.options??'';
  url.searchParams.delete('options');
  return new Pool({...config,connectionString:url.toString(),options:`${supplied} -c timezone=UTC`.trim()});
}

import {createHash,timingSafeEqual} from 'node:crypto';
import fs from 'node:fs';

export const MAX_WISH_TOKENS=20,MAX_WISH_IPS=20,MAX_WISH_GRANT_PROFILES=20_000,MAX_WISH_GRANT_BYTES=64*1024*1024;
export interface DeviceToken {hash:string;label:string;createdAt:string}
export interface ProfileGrants {tokens:DeviceToken[];ips:string[]}
export const hashWishToken=(token:string)=>createHash('sha256').update(token,'utf8').digest('hex');
export function sameWishTokenHash(a:string,b:string) {
  const left=Buffer.from(a,'hex'),right=Buffer.from(b,'hex');
  return left.length===right.length&&timingSafeEqual(left,right);
}

/** Preserve the legacy file's accepted token/IP semantics and bounded limits. */
export function parseProfileGrants(value:unknown):ProfileGrants {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Invalid Wish access grants');
  const record=value as {tokens?:unknown;ips?:unknown};
  const tokens=Array.isArray(record.tokens)?record.tokens.filter((entry):entry is DeviceToken=>!!entry&&typeof entry==='object'
    &&typeof entry.hash==='string'&&typeof entry.label==='string'&&typeof entry.createdAt==='string'):[];
  const ips=Array.isArray(record.ips)?record.ips.filter((entry):entry is string=>typeof entry==='string'):[];
  return {tokens:tokens.slice(0,MAX_WISH_TOKENS),ips:ips.slice(0,MAX_WISH_IPS)};
}

export function readLegacyWishGrants(file:string):Map<string,ProfileGrants> {
  if(!fs.existsSync(file))return new Map();
  if(!fs.statSync(file).isFile()||fs.statSync(file).size>MAX_WISH_GRANT_BYTES)throw new Error('Wish access file exceeds its supported format or size');
  let parsed:unknown;
  try{parsed=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw new Error('Wish access file is unreadable');}
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('Wish access file has an unexpected shape');
  const rows=new Map<string,ProfileGrants>();
  for(const [id,value] of Object.entries(parsed)) {
    if(!/^import-[a-f0-9]{32}$/.test(id)||!value||typeof value!=='object'||Array.isArray(value))continue;
    if(rows.size>=MAX_WISH_GRANT_PROFILES)throw new Error('Wish access file exceeds the profile limit');
    rows.set(id,parseProfileGrants(value));
  }
  return rows;
}

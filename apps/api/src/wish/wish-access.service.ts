import {HttpException,Inject,Injectable,NotFoundException,Optional,ServiceUnavailableException,type OnModuleInit} from '@nestjs/common';
import {randomBytes,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {Prisma,type PrismaClient} from '@prisma/client';
import {PRISMA} from '../database/database.module';
import {normalizeIp} from './wish-query.validation';
import {hashWishToken,MAX_WISH_GRANT_PROFILES,MAX_WISH_IPS,MAX_WISH_TOKENS,parseProfileGrants,readLegacyWishGrants,
  sameWishTokenHash,type ProfileGrants} from './wish-access-data';

type Database=PrismaClient|Prisma.TransactionClient;
type Proof={token?:string;ip?:string};

/** Private Core grants are shared by API/worker processes; local SQLite retains its file adapter. */
@Injectable()
export class WishAccessService implements OnModuleInit {
  private readonly storePath:string;
  private ready:Promise<void>|null=null;
  constructor(@Optional() storePath?:string,@Optional() @Inject(PRISMA) private readonly prisma:Database|null=null) {
    this.storePath=storePath??process.env.WISH_ACCESS_PATH??path.resolve(process.cwd(),'.data','wish-access.json');
    if(!prisma)readLegacyWishGrants(this.storePath);
  }
  async onModuleInit(){if(this.prisma)await this.assertReady();}
  scoped(tx:Prisma.TransactionClient){return new WishAccessService(this.storePath,tx);}
  private assertReady() {
    if(!this.prisma)return Promise.resolve();
    if(!this.ready)this.ready=this.prisma.wishAccessState.findUnique({where:{singleton:true}}).then(row=>{
      if(!row?.ready)throw new ServiceUnavailableException('Wish access migration has not completed');
    }).catch(error=>{this.ready=null;throw error;});
    return this.ready;
  }
  private async read(profileId:string) {
    if(!this.prisma)return readLegacyWishGrants(this.storePath).get(profileId)??null;
    await this.assertReady();
    const row=await this.prisma.wishAccessGrant.findUnique({where:{profileId}});
    return row?parseProfileGrants(row.grants):null;
  }
  private async change<T>(profileId:string,create:boolean,missing:T,work:(grants:ProfileGrants)=>T):Promise<T> {
    if(!this.prisma) {
      const rows=readLegacyWishGrants(this.storePath);let grants=rows.get(profileId);
      if(!grants&&!create)return missing;
      if(!grants) {
        if(rows.size>=MAX_WISH_GRANT_PROFILES)throw new ServiceUnavailableException('Wish access storage capacity reached');
        grants={tokens:[],ips:[]};rows.set(profileId,grants);
      }
      const before=JSON.stringify(grants),result=work(grants);
      if(before!==JSON.stringify(grants)) {
        fs.mkdirSync(path.dirname(this.storePath),{recursive:true});
        const temporary=this.storePath+'.'+randomUUID()+'.tmp';
        try{fs.writeFileSync(temporary,JSON.stringify(Object.fromEntries(rows),null,2),{mode:0o600});fs.renameSync(temporary,this.storePath);}
        finally{fs.rmSync(temporary,{force:true});}
      }
      return result;
    }
    await this.assertReady();
    const transaction=async(tx:Prisma.TransactionClient)=>{
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wish-access:'+profileId},734929))`;
      const row=await tx.wishAccessGrant.findUnique({where:{profileId}});
      if(!row&&!create)return missing;
      if(!row) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(734928)`;
        if(await tx.wishAccessGrant.count()>=MAX_WISH_GRANT_PROFILES)throw new ServiceUnavailableException('Wish access storage capacity reached');
      }
      const grants=row?parseProfileGrants(row.grants):{tokens:[],ips:[]};
      const before=JSON.stringify(grants),result=work(grants);
      if(!row||before!==JSON.stringify(grants)) {
        const data=grants as unknown as Prisma.InputJsonValue;
        await tx.wishAccessGrant.upsert({where:{profileId},create:{profileId,grants:data},update:{grants:data,updatedAt:new Date()}});
      }
      return result;
    };
    return '$transaction' in this.prisma?this.prisma.$transaction(transaction,{timeout:15_000,maxWait:5_000}):transaction(this.prisma);
  }
  private findToken(grants:ProfileGrants,token:string|undefined) {
    if(!token||!/^wtk_[a-f0-9]{48}$/.test(token))return false;
    const hash=hashWishToken(token);return grants.tokens.some(entry=>sameWishTokenHash(entry.hash,hash));
  }
  private authorized(grants:ProfileGrants,proof:Proof) {
    return this.findToken(grants,proof.token)||!!proof.ip&&grants.ips.includes(normalizeIp(proof.ip));
  }
  private rememberIp(grants:ProfileGrants,ip:string) {
    const normalized=normalizeIp(ip);
    if(normalized!=='unknown'&&grants.ips[0]!==normalized)grants.ips=[normalized,...grants.ips.filter(value=>value!==normalized)].slice(0,MAX_WISH_IPS);
  }
  private addToken(grants:ProfileGrants,label:string) {
    if(grants.tokens.length>=MAX_WISH_TOKENS)throw new HttpException('Too many device tokens for this profile',429);
    const token='wtk_'+randomBytes(24).toString('hex');
    grants.tokens.push({hash:hashWishToken(token),label:label.slice(0,64),createdAt:new Date().toISOString()});return token;
  }
  async hasGrants(profileId:string) {
    const grants=await this.read(profileId);return !!grants&&(grants.tokens.length>0||grants.ips.length>0);
  }
  async checkAccess(profileId:string,proof:Proof) {
    if(proof.token&&proof.ip)return this.change(profileId,false,false,grants=>{
      if(!this.findToken(grants,proof.token))return !!proof.ip&&grants.ips.includes(normalizeIp(proof.ip));
      this.rememberIp(grants,proof.ip!);return true;
    });
    const grants=await this.read(profileId);return !!grants&&this.authorized(grants,proof);
  }
  async checkToken(profileId:string,token:string|undefined) {
    const grants=await this.read(profileId);return !!grants&&this.findToken(grants,token);
  }
  async checkAnyToken(profileId:string,tokens:readonly string[]) {
    const grants=await this.read(profileId);return !!grants&&tokens.some(token=>this.findToken(grants,token));
  }
  async grantImporterAccess(profileId:string,ip:string):Promise<string|null> {
    return this.change(profileId,true,null,grants=>{this.rememberIp(grants,ip);return grants.tokens.length?null:this.addToken(grants,'first-import');});
  }
  async issueDeviceToken(profileId:string,label='device',proof?:Proof) {
    return this.change(profileId,true,'',grants=>{
      if(proof&&!this.authorized(grants,proof))throw new NotFoundException('Profile not found');
      if(proof?.token&&proof.ip)this.rememberIp(grants,proof.ip);
      return this.addToken(grants,label);
    });
  }
  async revokeToken(profileId:string,token:string|undefined) {
    return this.change(profileId,false,false,grants=>{
      if(!this.findToken(grants,token))return false;
      const hash=hashWishToken(token!);grants.tokens=grants.tokens.filter(entry=>!sameWishTokenHash(entry.hash,hash));return true;
    });
  }
  async clearIps(profileId:string,token:string|undefined) {
    return this.change(profileId,false,false,grants=>{if(!this.findToken(grants,token))return false;grants.ips=[];return true;});
  }
}

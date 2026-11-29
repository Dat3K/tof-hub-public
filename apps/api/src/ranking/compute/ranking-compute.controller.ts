import {BadRequestException,Body,Controller,ForbiddenException,Get,Header,Headers,HttpCode,Post,Res,ServiceUnavailableException,StreamableFile} from '@nestjs/common';
import {gzip} from 'node:zlib';
import {promisify} from 'node:util';
import {checkAdminKey} from '../../security/admin-key';
import {projectionInteger} from '../projection/projection-config';
import {parseRankingQuery,RankingService} from '../ranking.service';
import {COMPUTE_PROTOCOL,ComputeRequestSchema,MAX_COMPUTE_BYTES} from './compute-contract';
import {ComputeLimiter} from './compute-limiter';
const compress=promisify(gzip);

@Controller('internal/ranking-compute')
export class RankingComputeController {
  private readonly limiter=new ComputeLimiter(projectionInteger(process.env,'RANKING_COMPUTE_SERVER_CONCURRENCY',2,1,16));
  constructor(private readonly ranking:RankingService) {}
  private authorize(key?:string) {
    const secret=process.env.RANKING_COMPUTE_SECRET;
    if(process.env.RANKING_COMPUTE_SERVER_ENABLED!=='true'||!secret||secret.length<32||!checkAdminKey(key,secret))throw new ForbiddenException();
  }
  @Get('version') @Header('Cache-Control','no-store')
  version(@Headers('x-tof-compute-key') key?:string) {
    this.authorize(key);
    return this.limiter.run(async()=>({protocol:COMPUTE_PROTOCOL,version:await this.ranking.computeVersion()}));
  }
  @Post('board') @HttpCode(200) @Header('Cache-Control','no-store')
  board(@Body() body:unknown,@Headers('x-tof-compute-key') key?:string,@Headers('accept-encoding') encoding?:string,
    @Res({passthrough:true}) response?:{setHeader:(name:string,value:string)=>unknown}) {
    this.authorize(key);
    const parsed=ComputeRequestSchema.safeParse(body);
    if(!parsed.success)throw new BadRequestException('Invalid compute request');
    const {board,query,expectedVersion,deadline}=parsed.data;
    if(deadline<=Date.now()||deadline>Date.now()+185_000)throw new BadRequestException('Invalid compute deadline');
    const normalized=parseRankingQuery(query);
    return this.limiter.run(async()=>{
      if(Date.now()>=deadline)throw new ServiceUnavailableException('Compute deadline expired');
      const result=await this.ranking.computeBoard(board,normalized,expectedVersion,deadline);
      // Do not release the permit early on disconnect/timeout while SQL still runs.
      if(Date.now()>=deadline)throw new ServiceUnavailableException('Compute deadline expired');
      const json=Buffer.from(JSON.stringify(result));
      if(json.length>MAX_COMPUTE_BYTES)throw new ServiceUnavailableException('Compute response exceeds budget');
      if(response&&/\bgzip\b/.test(encoding??'')&&json.length>=16*1024) {
        response.setHeader('Content-Encoding','gzip');response.setHeader('Vary','Accept-Encoding');
        return new StreamableFile(await compress(json,{level:1}),{type:'application/json'});
      }
      return result;
    });
  }
}

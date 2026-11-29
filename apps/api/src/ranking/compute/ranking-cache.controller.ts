import {BadRequestException,Body,Controller,ForbiddenException,Header,HttpCode,Post} from '@nestjs/common';
import {Headers} from '@nestjs/common';
import {checkAdminKey} from '../../security/admin-key';
import {parseRankingQuery} from '../ranking.service';
import {ComputeRequestSchema} from './compute-contract';
import {RankingGatewayService} from './ranking-gateway.service';

@Controller('internal/ranking-cache')
export class RankingCacheController {
  constructor(private readonly gateway:RankingGatewayService) {}
  @Post('warm') @HttpCode(200) @Header('Cache-Control','no-store')
  warm(@Body() body:unknown,@Headers('x-tof-compute-key') key?:string) {
    const secret=process.env.RANKING_COMPUTE_SECRET;
    if(!this.gateway.enabled||!secret||secret.length<32||!checkAdminKey(key,secret))throw new ForbiddenException();
    const parsed=ComputeRequestSchema.safeParse(body);
    if(!parsed.success||parsed.data.deadline<=Date.now()||parsed.data.deadline>Date.now()+185_000)throw new BadRequestException('Invalid warmup request');
    const q=parseRankingQuery(parsed.data.query);
    if(q.q)throw new BadRequestException('Only public live boards can be warmed');
    return this.gateway.warm(parsed.data.board,q,parsed.data.expectedVersion);
  }
}

import {Module} from '@nestjs/common';
import {RankingController} from './ranking.controller';
import {RankingService} from './ranking.service';
import {InspectImportService} from './inspect-import.service';
import {PioneerModule} from './pioneer/pioneer.module';
import {RankingCacheModule} from './cache/ranking-cache.module';
import {RankingCacheWarmupService} from './cache/ranking-cache-warmup.service';
import {RankingComputeController} from './compute/ranking-compute.controller';
import {RankingComputeClient} from './compute/ranking-compute-client';
import {RankingGatewayService} from './compute/ranking-gateway.service';
import {RankingCacheController} from './compute/ranking-cache.controller';
import {DistributedWarmupService} from './compute/distributed-warmup.service';

@Module({
  imports:[PioneerModule,RankingCacheModule],
  controllers:[RankingController,RankingComputeController,RankingCacheController],
  providers:[RankingService,InspectImportService,RankingCacheWarmupService,RankingComputeClient,RankingGatewayService,DistributedWarmupService],
  exports:[RankingService,RankingCacheModule,RankingCacheWarmupService],
})
export class RankingModule {}

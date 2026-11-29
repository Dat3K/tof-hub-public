import {Global,Logger,Module} from '@nestjs/common';
import type {PrismaClient} from '@prisma/client';
import {PRISMA} from '../database/database.module';
import {PlayerStoreService} from './player-store.service';
import {PrismaPlayerStoreRepository} from './prisma-player-store.repository';
import {loadScoringCatalog} from './scoring-catalog';
import {TestAccountsService} from './test-accounts.service';
import {NegativeCombatScoreService} from './negative-combat-score.service';
import {PwgIdentityService} from './pwg-identity.service';
import {PlayerDirectoryService} from './player-directory.service';
import {PlayersController} from './players.controller';
import {isScoringRevisionCurrent} from './scoring-revision';
import {PrismaPlayerImportCoordinator} from './prisma-player-import';
import {importProjectionFingerprint,importWriteMode} from './source-import';
import {ImportCoreClient} from './import-core-client';
import {ImportCoreController} from './import-core.controller';

export const PLAYER_STORE='PLAYER_STORE';

/** Postgres-only. Without it imports still work; nothing about players is stored. */
async function playerStore(prisma:PrismaClient|null,core:ImportCoreClient):Promise<PlayerStoreService|null> {
  if(!prisma) {
    if(importWriteMode()==='source')throw new Error('Source imports require authoritative PostgreSQL');
    return null;
  }
  const catalog=loadScoringCatalog();
  if(!catalog)throw new Error('Generated build catalog not found: current ranking scores cannot be verified.');
  // Stored scores are served as they are; only a manual rescore changes them (docs/architecture/server-release.md).
  const fingerprint=importProjectionFingerprint(catalog);
  if(!fingerprint&&!await isScoringRevisionCurrent(prisma,catalog))new Logger('PlayerStore').warn('Stored ranking scores were computed with a different scoring model or catalog. Run pnpm --filter api rescore:players if rankings should change; see docs/operations.md.');
  return new PlayerStoreService(new PrismaPlayerStoreRepository(prisma),catalog,new PrismaPlayerImportCoordinator(prisma,fingerprint?{catalog,fingerprint}:undefined,core.enabled?core:undefined));
}

@Global()
@Module({controllers:[PlayersController,ImportCoreController],providers:[ImportCoreClient,PlayerDirectoryService,TestAccountsService,NegativeCombatScoreService,PwgIdentityService,{provide:PLAYER_STORE,useFactory:playerStore,inject:[PRISMA,ImportCoreClient]}],exports:[PLAYER_STORE,ImportCoreClient,TestAccountsService,NegativeCombatScoreService,PwgIdentityService]})
export class PlayersModule {}

import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AgentCoreModule } from '../agents/agent-core.module.js';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { AssistantClientModule } from '../assistant/assistant-client.module.js';
import { DecisionClientModule } from '../assistant/decision-client.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { EmbeddingModule } from '../embedding/embedding.module.js';
import { GraphModule } from '../graph/graph.module.js';
import { ParsersModule } from '../import/parsers/parsers.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PublicRateLimiter } from '../public/public-rate-limit.js';
import { RedisModule } from '../redis/redis.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { MemoryAccessService } from './memory-access.service.js';
import { MemoryBanksService } from './memory-banks.service.js';
import { MemoryConsolidationService } from './memory-consolidation.service.js';
import { MemoryDirectivesService } from './memory-directives.service.js';
import { MemoryIntakeService } from './memory-intake.service.js';
import { MemoryManagementService } from './memory-management.service.js';
import { MemoryMentalModelsService } from './memory-mental-models.service.js';
import { MemoryOperationsService } from './memory-operations.service.js';
import { MemoryQueueModule } from './memory-queue.module.js';
import { MemoryRateService } from './memory-rate.service.js';
import { MEMORY_RERANKER_PROVIDER, createMemoryReranker } from './memory-reranker.js';
import { MemoryRecallService } from './memory-recall.service.js';
import { MemoryReflectService } from './memory-reflect.service.js';
import { MemoryRuntimeService } from './memory-runtime.service.js';
import { MemoryRetainService } from './memory-retain.service.js';
import { MemoryUnitsService } from './memory-units.service.js';

/**
 * Memory banks (#986), the controller-free half: the request resolver and the
 * services behind the Hindsight-shaped routes. Loadable by every process —
 * the worker retains through the same `MemoryRetainService` the API does, and
 * the platform's MCP server (#1764) offers the `memory` toolset over
 * `MemoryIntakeService`, `MemoryRecallService` and `MemoryReflectService`.
 */
@Module({
  imports: [
    PrismaModule,
    AuthCoreModule,
    PermissionsCoreModule,
    GraphModule,
    EmbeddingModule,
    AgentCoreModule,
    AiCoreModule,
    AssistantClientModule,
    DecisionClientModule,
    MemoryQueueModule,
    ParsersModule,
    StorageModule,
    // The rate limiter's Redis, provided here as ApiRunnerCoreModule does: the
    // module carrying the auth routes has controllers, so it cannot be imported.
    RedisModule,
  ],
  providers: [
    { provide: MEMORY_RERANKER_PROVIDER, inject: [ConfigService], useFactory: createMemoryReranker },
    PublicRateLimiter,
    MemoryAccessService,
    MemoryBanksService,
    MemoryConsolidationService,
    MemoryDirectivesService,
    MemoryIntakeService,
    MemoryManagementService,
    MemoryMentalModelsService,
    MemoryOperationsService,
    MemoryRateService,
    MemoryRecallService,
    MemoryReflectService,
    MemoryRuntimeService,
    MemoryRetainService,
    MemoryUnitsService,
  ],
  exports: [
    MemoryAccessService,
    MemoryBanksService,
    MemoryConsolidationService,
    MemoryDirectivesService,
    MemoryIntakeService,
    MemoryManagementService,
    MemoryMentalModelsService,
    MemoryOperationsService,
    MemoryRateService,
    MemoryRecallService,
    MemoryReflectService,
    MemoryRuntimeService,
    MemoryRetainService,
    MemoryUnitsService,
  ],
})
export class MemoryCoreModule {}

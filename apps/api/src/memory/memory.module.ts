import { Module } from '@nestjs/common';
import { CapturesCoreModule } from '../captures/captures-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { MemoryApiController } from './memory-api.controller.js';
import { MemoryApiService } from './memory-api.service.js';
import { MemoryCoreModule } from './memory-core.module.js';
import { MemoryOperationsSweeper } from './memory-operations.sweeper.js';
import { MemoryWebController } from './memory-web.controller.js';
import { MemoryWebCoreModule } from './memory-web-core.module.js';

/**
 * Memory banks (#986): `/v1/memory` — the native memory API (#1763) and the
 * web pages' routes. API-only: it carries controllers and the operation
 * sweeper, which a second process must not run. The services live in the
 * controller-free halves: `MemoryCoreModule` (both processes) and
 * `MemoryWebCoreModule` (the API and the MCP server), as the MCP `memory`
 * toolset (#1764) shares them.
 */
@Module({
  imports: [MemoryCoreModule, MemoryWebCoreModule, PermissionsCoreModule, CapturesCoreModule],
  controllers: [MemoryApiController, MemoryWebController],
  providers: [MemoryOperationsSweeper, MemoryApiService],
  exports: [MemoryCoreModule],
})
export class MemoryModule {}

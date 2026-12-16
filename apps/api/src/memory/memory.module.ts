import { Module } from '@nestjs/common';
import { MemoryApiController } from './memory-api.controller.js';
import { MemoryApiService } from './memory-api.service.js';
import { MemoryBanksController, MemoryManagementController, MemoryProbeController } from './memory-banks.controller.js';
import { CapturesCoreModule } from '../captures/captures-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { MemoryCoreModule } from './memory-core.module.js';
import { MemoryFilesIndexSweeper } from './memory-files-index.sweeper.js';
import { MemoryMcpController } from './memory-mcp.controller.js';
import { MemoryOperationsSweeper } from './memory-operations.sweeper.js';
import { MemoryUnitsController } from './memory-units.controller.js';
import { MemoryWebCoreModule } from './memory-web-core.module.js';
import { MemoryWebController } from './memory-web.controller.js';

/**
 * Memory banks (#986): the Hindsight-shaped routes, and this platform's own
 * web routes (#994). API-only — it carries controllers and the two sweepers,
 * which a second process must not run. The services live in the controller-free
 * halves: `MemoryCoreModule` (both processes) and `MemoryWebCoreModule` (the
 * API and the MCP server), as the platform's own memory API (#1763) and the
 * MCP `memory` toolset (#1764) share them.
 */
@Module({
  imports: [MemoryCoreModule, MemoryWebCoreModule, PermissionsCoreModule, CapturesCoreModule],
  controllers: [MemoryBanksController, MemoryManagementController, MemoryUnitsController, MemoryMcpController, MemoryProbeController, MemoryWebController, MemoryApiController],
  // API-only: the sweepers re-enqueue and would run twice in a second process.
  providers: [MemoryFilesIndexSweeper, MemoryOperationsSweeper, MemoryApiService],
  exports: [MemoryCoreModule],
})
export class MemoryModule {}

import { Module } from '@nestjs/common';
import { CapturesCoreModule } from '../captures/captures-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { MemoryCoreModule } from './memory-core.module.js';
import { MemoryFilesService } from './memory-files.service.js';
import { MemoryGraphService } from './memory-graph.service.js';
import { MemoryWebService } from './memory-web.service.js';

/**
 * The controller-free half of the memory routes that read and delete what a
 * bank holds — the graph and file services beside `MemoryWebService`, whose
 * `memories` and `deleteUnit` the MCP `memory` toolset calls (#1764).
 *
 * Not part of `MemoryCoreModule`, because `MemoryWebService.promote` reaches
 * `CaptureService` and the worker loads `MemoryCoreModule`: the
 * `worker-loads-no-captures` line of `.dependency-cruiser.cjs` keeps captures
 * out of it. Its two importers, `MemoryModule` and `McpCoreModule`, both run
 * in the API process.
 */
@Module({
  imports: [MemoryCoreModule, PermissionsCoreModule, CapturesCoreModule],
  providers: [MemoryGraphService, MemoryFilesService, MemoryWebService],
  exports: [MemoryGraphService, MemoryFilesService, MemoryWebService],
})
export class MemoryWebCoreModule {}

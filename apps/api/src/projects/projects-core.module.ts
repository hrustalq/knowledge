import { ReadCacheCoreModule } from '../cache/read-cache.module.js';
import { Module } from '@nestjs/common';
import { ActivityCoreModule } from '../activity/activity-core.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { GitCoreModule } from '../git/git-core.module.js';
import { CheckpointService } from './checkpoint.service.js';
import { BoardService } from './board.service.js';
import { ProjectsService } from './projects.service.js';

/**
 * Workspace > Project > Document, without the controller — so the worker can
 * resolve projects while writing pages (docs/features/19). The controller-bearing
 * ProjectsModule imports this and re-exports it.
 */
@Module({
  imports: [ReadCacheCoreModule, PrismaModule, ActivityCoreModule, PermissionsCoreModule, GitCoreModule],
  providers: [ProjectsService, BoardService, CheckpointService],
  exports: [ProjectsService, BoardService, CheckpointService],
})
export class ProjectsCoreModule {}

import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { WorkspaceBoardResponse } from '@knowledge/contracts';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import { PermissionService } from '../permissions/permission.service.js';
import { WorkspaceBoardQuery } from './board.dto.js';
import { BoardService } from './board.service.js';

@ApiTags('workspaces')
@Controller('v1/workspaces/:id/board')
export class WorkspaceBoardController {
  constructor(private readonly board: BoardService, private readonly permissions: PermissionService) {}

  @Get()
  @Access('viewer', 'workspace', { guests: true })
  @Returns('WorkspaceBoardResponse')
  @ApiOperation({ summary: 'Read accessible workspace tasks, optionally filtered by project, lane, blockers, pages, area or tag' })
  async get(
    @Param('id', ParseUuidPipe) id: string,
    @Query() query: WorkspaceBoardQuery,
    @CurrentPrincipal() principal: Principal,
  ): Promise<WorkspaceBoardResponse> {
    const { projectId, ...filter } = query;
    return this.board.workspace(await this.permissions.scopeFor(principal, id), projectId, filter);
  }
}

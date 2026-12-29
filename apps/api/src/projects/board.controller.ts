import { Body, Controller, Get, Param, ParseIntPipe, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { BoardWriteResponse, ProjectBoardResponse } from '@knowledge/contracts';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import { AccessService } from '../auth/access.service.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import { PermissionService } from '../permissions/permission.service.js';
import { BoardFilterQuery, BoardTaskDto, EditBoardTaskDto } from './board.dto.js';
import { BoardService } from './board.service.js';

@ApiTags('projects')
@Controller('v1/projects/:id/board')
export class BoardController {
  constructor(
    private readonly board: BoardService,
    private readonly access: AccessService,
    private readonly permissions: PermissionService,
  ) {}

  private async scope(id: string, principal: Principal) {
    return this.permissions.scopeFor(principal, await this.access.workspaceOfProject(id));
  }

  @Get()
  @Access('viewer', 'project')
  @Returns('ProjectBoardResponse')
  @ApiOperation({ summary: 'Read project tasks, visible document references and available releases; filters narrow the tasks only' })
  async get(
    @Param('id', ParseUuidPipe) id: string,
    @Query() filter: BoardFilterQuery,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ProjectBoardResponse> {
    return this.board.read(id, await this.scope(id, principal), filter);
  }

  @Post()
  @Access('editor', 'project')
  @Returns('BoardWriteResponse')
  @ApiOperation({ summary: 'Create a task with optional subtasks' })
  async create(
    @Param('id', ParseUuidPipe) id: string,
    @Body() dto: BoardTaskDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<BoardWriteResponse> {
    return this.board.save(id, await this.scope(id, principal), dto);
  }

  @Put(':taskId')
  @Access('editor', 'project')
  @Returns('BoardWriteResponse')
  @ApiOperation({ summary: 'Replace a task at its expected version and optionally decompose it' })
  async edit(
    @Param('id', ParseUuidPipe) id: string,
    @Param('taskId', ParseIntPipe) taskId: number,
    @Body() dto: EditBoardTaskDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<BoardWriteResponse> {
    return this.board.save(id, await this.scope(id, principal), dto, { taskId, version: dto.version, unlinkDocumentIds: dto.unlinkDocumentIds ?? [] });
  }
}

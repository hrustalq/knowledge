import { BadRequestException, Body, Controller, Get, Header, Param, ParseIntPipe, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { BoardWriteResponse, ProjectBoardResponse, TaskCheckpointResponse } from '@knowledge/contracts';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import { AccessService } from '../auth/access.service.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import { PermissionService } from '../permissions/permission.service.js';
import { checkpointSave } from './checkpoint-tools.js';
import { CheckpointService, requireCheckpointProject } from './checkpoint.service.js';
import { BoardFilterQuery, BoardTaskDto, CheckpointQuery, EditCheckpointDto, EditBoardTaskDto } from './board.dto.js';
import { BoardService } from './board.service.js';

@ApiTags('projects')
@Controller('v1/projects/:id/board')
export class BoardController {
  constructor(
    private readonly board: BoardService,
    private readonly access: AccessService,
    private readonly permissions: PermissionService,
    private readonly checkpoints: CheckpointService,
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

  @Get(':taskId/checkpoint')
  @Header('Cache-Control', 'private, no-store')
  @Access('viewer', 'project')
  @Returns('TaskCheckpointResponse')
  @ApiOperation({ summary: 'Inspect one private or explicitly shared task checkpoint' })
  async checkpoint(
    @Param('id', ParseUuidPipe) id: string,
    @Param('taskId', ParseIntPipe) taskId: number,
    @Query() query: CheckpointQuery,
    @CurrentPrincipal() principal: Principal,
  ): Promise<TaskCheckpointResponse> {
    requireCheckpointProject(principal, id);
    return this.checkpoints.read(await this.scope(id, principal), { projectId: id, taskId, audience: query.audience });
  }

  @Put(':taskId/checkpoint')
  @Header('Cache-Control', 'private, no-store')
  @Access('editor', 'project')
  @Returns('TaskCheckpointResponse')
  @ApiOperation({ summary: 'Correct a checkpoint or erase its history at the expected version' })
  async updateCheckpoint(
    @Param('id', ParseUuidPipe) id: string,
    @Param('taskId', ParseIntPipe) taskId: number,
    @Body() dto: EditCheckpointDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<TaskCheckpointResponse> {
    requireCheckpointProject(principal, id);
    const scope = await this.scope(id, principal);
    const parsed = checkpointSave.safeParse({ ...dto, workspaceId: scope.workspaceId, projectId: id, taskId });
    if (!parsed.success) throw new BadRequestException();
    await this.checkpoints.save(scope, parsed.data, principal.apiKey?.id);
    return this.checkpoints.read(scope, parsed.data);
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

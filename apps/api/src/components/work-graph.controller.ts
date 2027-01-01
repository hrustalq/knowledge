import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import type { WorkGraphRequest, WorkGraphResponse } from '@knowledge/contracts';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import { AccessService } from '../auth/access.service.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import { PermissionService } from '../permissions/permission.service.js';
import { WorkGraphService } from './work-graph.service.js';

export class WorkGraphQuery implements WorkGraphRequest {
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(2147483647) taskId?: number;
  @ApiPropertyOptional() @IsOptional() @IsUUID() documentId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1024) @Matches(/\S/) path?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() sourceId?: string;
  @ApiPropertyOptional() @IsOptional() @Matches(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i) expectedHeadSha?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(4) depth?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(2) @Max(24) limit?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(600) @Max(4000) budget?: number;
}

@ApiTags('projects')
@Controller('v1/projects/:id/work-graph')
export class WorkGraphController {
  constructor(
    private readonly graph: WorkGraphService,
    private readonly access: AccessService,
    private readonly permissions: PermissionService,
  ) {}

  @Get()
  @Access('viewer', 'project')
  @Header('Cache-Control', 'private, no-store')
  @Returns('WorkGraphResponse')
  @ApiOperation({ summary: 'Trace one task, document or indexed file to nearby work in this project' })
  async read(
    @Param('id', ParseUuidPipe) projectId: string,
    @Query() query: WorkGraphQuery,
    @CurrentPrincipal() principal: Principal,
  ): Promise<WorkGraphResponse> {
    const scope = await this.permissions.scopeFor(principal, await this.access.workspaceOfProject(projectId));
    return this.graph.read(scope, projectId, query, principal.apiKey?.projectIds);
  }
}

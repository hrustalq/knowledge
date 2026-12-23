import { Body, Controller, type ExecutionContext, Get, Query, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import type {
  SkillImportStatusResponse,
  SkillPackageReviewResponse,
  ReserveManualSkillImportResponse,
  StagedSkillImportResponse,
} from '@knowledge/contracts/ai/skills';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe as ParseUUIDPipe } from '../common/validation.js';
import {
  PreviewSkillImportDto,
  SelectSkillImportDto,
  StageSkillImportDto,
  FinalizeManualSkillImportDto,
  FinalizeSkillImportDto,
  ReserveManualSkillImportDto,
} from './skill-imports.dto.js';
import { SkillPreviewService } from './skill-preview.service.js';
import { invalidRequest, SkillImportsService } from './skill-imports.service.js';

// Reject release claims before the global validation whitelist drops undeclared keys
// (including on finalize and stage, which accept no client-supplied source or target).
class UserSkillImportGuard {
  canActivate(context: ExecutionContext) {
    const { body } = context.switchToHttp().getRequest<Request>();
    if (body?.source === 'bundled' || body?.provenance !== undefined || body?.target?.kind === 'built-in') {
      throw invalidRequest('release-managed');
    }
    return true;
  }
}

/**
 * Skill imports. `@Access('viewer', 'body')`
 * resolves the caller's workspace role through `workspaceId` in the body; a
 * guest is below viewer and refused by the guard. Whether the caller may
 * manage packages at the chosen scope is `SkillPolicyService.decide`, applied
 * inside the service (403/404) — the workspace role is only the outer door.
 */
@ApiTags('skills')
@Controller('v1/skills/imports')
@UseGuards(UserSkillImportGuard)
export class SkillImportsController {
  constructor(
    private readonly imports: SkillImportsService,
    private readonly previews: SkillPreviewService,
  ) {}

  @Post('manual')
  @Returns('ReserveManualSkillImportResponse')
  @Access('viewer', 'body')
  @ApiOperation({
    summary:
      'Reserve a manual skill upload at a target: returns the handle and presigned PUTs for declared files, ' +
      'or stores the pasted SKILL.md and returns no uploads. Authorizes the target before anything is staged.',
  })
  reserve(
    @Body() _dto: ReserveManualSkillImportDto,
    @CurrentPrincipal() principal: Principal,
    @Req() req: Request,
  ): Promise<ReserveManualSkillImportResponse> {
    // The global ValidationPipe validates the DTO for Swagger and coarse shape,
    // but its `whitelist` strips unknown top-level keys off the instance while
    // the raw parsed body keeps them. The service contract refuses any key the
    // route does not name, so hand it the raw body: an extra `ownerId` answers
    // the same localized 400 over HTTP as from a direct service call (#1908).
    // One exception is repository-wide, not specific to this route: the pipe's
    // `stripProtoKeys` sanitation deletes own `__proto__`, `constructor` and
    // `prototype` keys from every parsed body before any controller runs, so
    // those three names are dropped rather than refused here.
    return this.imports.reserveManualImport(principal, req.body);
  }

  @Post(':importId/finalize')
  @Returns('StagedSkillImportResponse')
  @Access('viewer', 'body')
  @ApiParam({ name: 'importId', format: 'uuid', description: 'The reservation handle the reserve route returned' })
  @ApiOperation({
    summary:
      'Verify the uploaded objects and package tree, store one immutable staged version and return its handle. ' +
      'Rechecks authority and expiry; a staged handle is an immutable replay. Never enables or activates.',
  })
  finalize(
    @Param('importId', ParseUUIDPipe) importId: string,
    @Body() dto: FinalizeManualSkillImportDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<StagedSkillImportResponse> {
    return this.imports.finalizeManualImport(principal, importId, { ...dto });
  }

  @Post('preview')
  @Returns('SkillImportStatusResponse')
  @Access('viewer', 'body')
  @ApiOperation({ summary: 'Queue a remote skill preview for this target and installer.' })
  reservePreview(
    @Body() dto: PreviewSkillImportDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SkillImportStatusResponse> {
    return this.previews.reserve(principal, dto);
  }

  @Post(':importId/preview')
  @Returns('SkillImportStatusResponse')
  @Access('viewer', 'body')
  @ApiOperation({ summary: 'Inspect a manual upload before staging.' })
  manualPreview(
    @Param('importId', ParseUUIDPipe) importId: string,
    @Body() dto: FinalizeSkillImportDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SkillImportStatusResponse> {
    return this.previews.manual(principal, importId, dto);
  }

  @Post(':importId/select')
  @Returns('SkillImportStatusResponse')
  @Access('viewer', 'body')
  @ApiOperation({ summary: 'Fetch one offered folder at its pinned revision.' })
  selectPreview(
    @Param('importId', ParseUUIDPipe) importId: string,
    @Body() dto: SelectSkillImportDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SkillImportStatusResponse> {
    return this.previews.select(principal, importId, dto);
  }

  @Post(':importId/stage')
  @Returns('SkillImportStatusResponse')
  @Access('viewer', 'body')
  @ApiOperation({ summary: 'Stage the previewed digest and explicit roles for review without activation.' })
  stagePreview(
    @Param('importId', ParseUUIDPipe) importId: string,
    @Body() dto: StageSkillImportDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SkillImportStatusResponse> {
    return this.previews.stage(principal, importId, dto);
  }

  @Get(':importId')
  @Returns('SkillImportStatusResponse')
  @Access('viewer', 'query')
  @ApiOperation({ summary: 'Read the original installer’s choices, preview or staging result.' })
  statusPreview(
    @Param('importId', ParseUUIDPipe) importId: string,
    @Query() dto: FinalizeSkillImportDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SkillImportStatusResponse> {
    return this.previews.status(principal, importId, dto);
  }
}

@ApiTags('skills')
@Controller('v1/skills/versions/:versionId/review')
export class SkillReviewsController {
  constructor(private readonly imports: SkillImportsService) {}

  @Get()
  @Returns('SkillPackageReviewResponse')
  @Access('viewer', 'query')
  @ApiOperation({ summary: 'Inspect the current policy review of an immutable skill package version.' })
  status(
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Query() dto: FinalizeSkillImportDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SkillPackageReviewResponse> {
    return this.imports.packageReview(principal, dto.workspaceId, versionId, 'status');
  }

  @Post('retry')
  @Returns('SkillPackageReviewResponse')
  @Access('viewer', 'body')
  @ApiOperation({ summary: 'Queue a transiently failed review within its existing backoff and run limit.' })
  retry(
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Body() dto: FinalizeSkillImportDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SkillPackageReviewResponse> {
    return this.imports.packageReview(principal, dto.workspaceId, versionId, 'retry');
  }
}

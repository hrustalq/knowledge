// ---------------------------------------------------------------------------
// Manual skill import routes (#1908, milestone 17 "Install and reuse Agent
// Skills across Knowledge agents", Phase 2 "Source adapters").
//
// Two routes only: reserve a manual upload handle (`POST /v1/skills/imports/manual`)
// and finalize the handle into a staged version
// (`POST /v1/skills/imports/:importId/finalize`). Later tasks own preview,
// fetch, confirm, activate and delete; this controller never streams a body —
// uploads go straight to object storage through the presigned PUTs the
// reservation returns.
// ---------------------------------------------------------------------------
import { Body, Controller, Param, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import type { ReserveManualSkillImportResponse, StagedSkillImportResponse } from '@knowledge/contracts/ai/skills';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe as ParseUUIDPipe } from '../common/validation.js';
import { FinalizeSkillImportDto, ReserveManualSkillImportDto } from './skill-imports.dto.js';
import { SkillImportsService } from './skill-imports.service.js';

/**
 * Manual skill imports: reserve and finalize. `@Access('viewer', 'body')`
 * resolves the caller's workspace role through `workspaceId` in the body; a
 * guest is below viewer and refused by the guard. Whether the caller may
 * manage packages at the chosen scope is `SkillPolicyService.decide`, applied
 * inside the service (403/404) — the workspace role is only the outer door.
 */
@ApiTags('skills')
@Controller('v1/skills/imports')
export class SkillImportsController {
  constructor(private readonly imports: SkillImportsService) {}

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
    @Body() dto: FinalizeSkillImportDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<StagedSkillImportResponse> {
    return this.imports.finalizeManualImport(principal, importId, { ...dto });
  }
}

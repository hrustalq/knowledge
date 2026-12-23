import { Body, Controller, Get, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import {
  AgentPinQueryDto, ChangeSkillRolesDto, ConfirmSkillInstallationDto, FinalizeSkillImportDto, SkillDiffQueryDto,
  SelectSkillPackageDto, SkillActivePreviewDto, SkillInstallationGuardDto, SkillLibraryListQueryDto, SkillLibraryDetailQueryDto, SkillVersionSelectionDto,
} from './skill-imports.dto.js';
import { SkillLibraryService } from './skill-library.service.js';

@ApiTags('skills')
@Controller('v1/skills')
export class SkillLibraryController {
  constructor(private readonly library: SkillLibraryService) {}

  @Get('agent-pins')
  @Access('admin', 'query')
  @Returns('SkillLibraryResponse')
  @ApiOperation({ summary: 'List active installations eligible for shared agent configuration.' })
  agentPins(@Query() dto: AgentPinQueryDto, @CurrentPrincipal() principal: Principal) {
    return this.library.agentPins(principal, dto);
  }

  @Get('installations')
  @Access('viewer', 'query', { guests: true })
  @Returns('SkillLibraryResponse')
  @ApiOperation({ summary: 'List eligible active skills or installations the caller can inspect.' })
  list(@Query() dto: SkillLibraryListQueryDto, @CurrentPrincipal() principal: Principal) {
    return this.library.list(principal, dto);
  }

  @Get('installations/:installationId')
  @Access('viewer', 'query', { guests: true })
  @Returns('SkillInstallationDetail')
  @ApiOperation({ summary: 'Get an eligible skill summary with optional active files or inspect versions, file inventories and activation history.' })
  detail(
    @Param('installationId', ParseUuidPipe) id: string,
    @Query() dto: SkillLibraryDetailQueryDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.detail(principal, id, dto);
  }

  @Get('installations/:installationId/files/:index')
  @Access('viewer', 'query', { guests: true })
  @Returns('SkillFilePreview')
  @ApiOperation({ summary: 'Preview a file from the exact eligible active version by zero-based index.' })
  activePreview(
    @Param('installationId', ParseUuidPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
    @Query() dto: SkillActivePreviewDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.activePreview(principal, id, index, dto);
  }

  @Post('installations/:installationId/select')
  @Access('viewer', 'body', { guests: true })
  @Returns('SkillPackageBody')
  @ApiOperation({ summary: 'Read the exact active SKILL.md for one explicitly selected task role.' })
  select(
    @Param('installationId', ParseUuidPipe) id: string,
    @Body() dto: SelectSkillPackageDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.select(principal, id, dto);
  }

  @Get('versions/:versionId/files/:index')
  @Access('viewer', 'query', { guests: true })
  @Returns('SkillFilePreview')
  @ApiOperation({ summary: 'Inspect a verified file by zero-based inventory index as bounded text or passive metadata.' })
  preview(
    @Param('versionId', ParseUuidPipe) versionId: string,
    @Param('index', ParseIntPipe) index: number,
    @Query() dto: FinalizeSkillImportDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.preview(principal, dto.workspaceId, versionId, index);
  }

  @Post('installations/:installationId/confirm')
  @Access('viewer', 'body')
  @Returns('SkillInstallationSummary')
  @ApiOperation({ summary: 'Confirm a reviewed install or upgrade against the current activation stamp. Upgrades retain existing roles.' })
  confirm(
    @Param('installationId', ParseUuidPipe) id: string,
    @Body() dto: ConfirmSkillInstallationDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.confirm(principal, id, dto);
  }

  @Get('installations/:installationId/diff')
  @Access('viewer', 'query')
  @Returns('SkillVersionDiff')
  @ApiOperation({ summary: 'Compare two stored versions by path, digest and executable mode with bounded text.' })
  diff(
    @Param('installationId', ParseUuidPipe) id: string,
    @Query() dto: SkillDiffQueryDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.diff(principal, id, dto);
  }

  @Post('installations/:installationId/rollback')
  @Access('viewer', 'body')
  @Returns('SkillInstallationSummary')
  @ApiOperation({ summary: 'Restore an exact previously activated version or request current review.' })
  rollback(
    @Param('installationId', ParseUuidPipe) id: string,
    @Body() dto: SkillVersionSelectionDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.activate(principal, id, dto, 'rollback');
  }

  @Post('installations/:installationId/enable')
  @Access('viewer', 'body')
  @Returns('SkillInstallationSummary')
  @ApiOperation({ summary: 'Re-enable the current version after checking its review.' })
  enable(
    @Param('installationId', ParseUuidPipe) id: string,
    @Body() dto: SkillVersionSelectionDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.activate(principal, id, dto, 'enable');
  }

  @Post('installations/:installationId/disable')
  @Access('viewer', 'body')
  @Returns('SkillInstallationSummary')
  @ApiOperation({ summary: 'Disable this installation and cancel outstanding reviews.' })
  disable(
    @Param('installationId', ParseUuidPipe) id: string,
    @Body() dto: SkillInstallationGuardDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.disable(principal, id, dto);
  }

  @Post('installations/:installationId/roles')
  @Access('viewer', 'body')
  @Returns('SkillInstallationSummary')
  @ApiOperation({ summary: 'Confirm a new task role assignment without changing the version.' })
  roles(
    @Param('installationId', ParseUuidPipe) id: string,
    @Body() dto: ChangeSkillRolesDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.roles(principal, id, dto);
  }

  @Post('installations/:installationId/remove')
  @Access('viewer', 'body')
  @Returns('SkillInstallationRemoval')
  @ApiOperation({ summary: 'Remove this installation and its version history. The audit trail is retained.' })
  remove(
    @Param('installationId', ParseUuidPipe) id: string,
    @Body() dto: SkillInstallationGuardDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.remove(principal, id, dto);
  }
}

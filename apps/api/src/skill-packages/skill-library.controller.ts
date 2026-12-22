import { Body, Controller, Get, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import { ConfirmSkillInstallationDto, FinalizeSkillImportDto, SkillLibraryQueryDto } from './skill-imports.dto.js';
import { SkillLibraryService } from './skill-library.service.js';

@ApiTags('skills')
@Controller('v1/skills')
export class SkillLibraryController {
  constructor(private readonly library: SkillLibraryService) {}

  @Get('installations')
  @Access('viewer', 'query', { guests: true })
  @Returns('SkillLibraryResponse')
  @ApiOperation({ summary: 'List eligible active skills or installations the caller can inspect.' })
  list(@Query() dto: SkillLibraryQueryDto, @CurrentPrincipal() principal: Principal) {
    return this.library.list(principal, dto);
  }

  @Get('installations/:installationId')
  @Access('viewer', 'query', { guests: true })
  @Returns('SkillInstallationDetail')
  @ApiOperation({ summary: 'Get an eligible skill summary or inspect versions, file inventories and activation history.' })
  detail(
    @Param('installationId', ParseUuidPipe) id: string,
    @Query() dto: SkillLibraryQueryDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.detail(principal, id, dto);
  }

  @Get('versions/:versionId/files/:index')
  @Access('viewer', 'query')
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
  @ApiOperation({ summary: 'Activate a reviewed version with explicit task roles if the expected active pointer still matches.' })
  confirm(
    @Param('installationId', ParseUuidPipe) id: string,
    @Body() dto: ConfirmSkillInstallationDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.library.confirm(principal, id, dto);
  }
}

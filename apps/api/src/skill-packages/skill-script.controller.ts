import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import { FinalizeSkillImportDto } from './skill-imports.dto.js';
import { ScriptConsentDto, ScriptEntryEditDto, ScriptGrantEditDto, ScriptInspectionDto, ScriptPolicyDto } from './skill-script.dto.js';
import { SkillScriptService } from './skill-script.service.js';

@ApiTags('skills')
@Controller('v1/skills')
export class SkillScriptController {
  constructor(private readonly scripts: SkillScriptService) {}

  @Get('scripts/policy')
  @Access('viewer', 'query')
  @Returns('SkillScriptCapability')
  @ApiOperation({ summary: 'Read the effective workspace ceiling and current consent revision.' })
  capability(@Query() query: FinalizeSkillImportDto, @CurrentPrincipal() actor: Principal) {
    return this.scripts.capability(actor, query.workspaceId);
  }

  @Put('scripts/policy')
  @Access('admin', 'body')
  @Returns('SkillScriptCapability')
  @ApiOperation({ summary: 'Opt in under the operator ceiling or disable and clear all workspace script consent.' })
  configure(@Body() input: ScriptPolicyDto, @CurrentPrincipal() actor: Principal) {
    return this.scripts.configure(actor, input);
  }

  @Post('installations/:installationId/scripts/inspect/:index')
  @HttpCode(200)
  @Access('viewer', 'body')
  @Returns('SkillScriptInspection')
  @ApiOperation({ summary: 'Verify an active script by inventory position and list consent choices without invoking it.' })
  inspect(@Param('installationId', ParseUuidPipe) id: string, @Param('index', ParseIntPipe) index: number,
    @Body() input: ScriptInspectionDto, @CurrentPrincipal() actor: Principal) {
    return this.scripts.inspect(actor, id, index, input);
  }

  @Put('installations/:installationId/scripts/entry')
  @Access('viewer', 'body')
  @Returns('SkillScriptCapability')
  @ApiOperation({ summary: 'Enable a reviewed script or disable it and clear its grants.' })
  entry(@Param('installationId', ParseUuidPipe) id: string, @Body() input: ScriptEntryEditDto, @CurrentPrincipal() actor: Principal) {
    return this.scripts.edit(actor, id, input);
  }

  @Put('installations/:installationId/scripts/grant')
  @Access('viewer', 'body')
  @Returns('SkillScriptCapability')
  @ApiOperation({ summary: 'Grant or revoke one enabled script for an agent or your own MCP connection and one audience.' })
  grant(@Param('installationId', ParseUuidPipe) id: string, @Body() input: ScriptGrantEditDto, @CurrentPrincipal() actor: Principal) {
    return this.scripts.edit(actor, id, input);
  }

  @Post('installations/:installationId/scripts/status')
  @HttpCode(200)
  @Access('viewer', 'body')
  @Returns('SkillScriptConsentStatus')
  @ApiOperation({ summary: 'Check consent for one exact script, recipient and audience without invoking it.' })
  status(@Param('installationId', ParseUuidPipe) id: string, @Body() input: ScriptConsentDto, @CurrentPrincipal() actor: Principal) {
    return this.scripts.status(actor, id, input);
  }
}

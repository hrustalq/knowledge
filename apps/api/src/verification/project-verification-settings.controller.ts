import { Body, Controller, Get, Param, ParseUUIDPipe, Patch } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { ProjectVerificationSettings } from '@knowledge/contracts';
import { Access, Policy } from '../auth/access.decorator.js';
import { Returns } from '../common/returns.decorator.js';
import { VerificationPolicyService } from './verification-policy.service.js';
import { UpdateProjectVerificationSettingsDto } from './verification.dto.js';

/**
 * A project's freshness thresholds (#921): review interval, reminder window,
 * inactivity and the empty-page size, each a sparse override of the
 * workspace's. Not behind the `knowledge-health` section switch: the
 * thresholds also decide page trust and the reminder sweep, which run with
 * the dashboard hidden. Writing them is `project-manage` (#1651) — a workspace
 * admin or the project's maintainer.
 */
@ApiTags('projects')
@Controller('v1/projects')
export class ProjectVerificationSettingsController {
  constructor(private readonly policy: VerificationPolicyService) {}

  @Get(':id/settings/verification')
  @Returns('ProjectVerificationSettings')
  @Access('viewer', 'project')
  @ApiOperation({ summary: "A project's freshness thresholds: what the workspace set, what the project set, and what applies" })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<ProjectVerificationSettings> {
    return this.policy.projectSettings(id);
  }

  @Patch(':id/settings/verification')
  @Returns('ProjectVerificationSettings')
  @Access('editor', 'project')
  @Policy('project-manage')
  @ApiOperation({ summary: "Override thresholds for this project (workspace admin or the project's maintainer); null inherits the workspace's" })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProjectVerificationSettingsDto,
  ): Promise<ProjectVerificationSettings> {
    return this.policy.updateProject(id, dto);
  }
}

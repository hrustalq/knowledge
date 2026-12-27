import { Body, Controller, Get, Patch, Req } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { CurrentPrincipal, PlatformAdmin, SessionOnly } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { clientIp } from '../common/client-ip.js';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { DEFAULT_MEMBERSHIP_ROLES, REGISTRATION_MODES, WORKSPACE_CREATION_MODES } from '@knowledge/contracts/identity';
import { AdminAccessService } from './admin-access.service.js';

@ApiTags('admin')
@PlatformAdmin()
@SessionOnly()
@CachePolicy('no-store')
@Controller('v1/admin/access-policy')
export class AdminAccessController {
  constructor(private readonly settings: AdminAccessService) {}

  @Get()
  @Returns('AdminAccessPolicyResponse')
  @ApiOperation({ summary: 'Read effective registration and workspace access settings (platform admin session)' })
  read() {
    return this.settings.read();
  }

  @Patch()
  @Returns('AdminAccessPolicyResponse')
  @ApiOperation({ summary: 'Confirm access settings on first run or save one section. Reload on stale revision (409).' })
  @ApiBody({ schema: {
    type: 'object', additionalProperties: false, required: ['revision'],
    properties: {
      revision: { type: 'integer', minimum: 1 },
      registration: { type: 'string', enum: [...REGISTRATION_MODES] },
      workspaceCreation: { type: 'string', enum: [...WORKSPACE_CREATION_MODES] },
      defaultMembership: {
        type: 'object', nullable: true, additionalProperties: false, required: ['workspaceId', 'role'],
        description: 'Active workspace for eligible uninvited signups. Send null to disable enrollment.',
        properties: {
          workspaceId: { type: 'string', format: 'uuid' },
          role: { type: 'string', enum: [...DEFAULT_MEMBERSHIP_ROLES] },
        },
      },
      requireVerifiedEmail: { type: 'boolean' },
    },
  } })
  save(@CurrentPrincipal() actor: Principal, @Body() body: unknown, @Req() req: Request) {
    return this.settings.save(actor, body, clientIp(req));
  }
}

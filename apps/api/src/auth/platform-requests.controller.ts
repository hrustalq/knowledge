import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, Matches, MaxLength, Min } from 'class-validator';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe, vmsg } from '../common/validation.js';
import { CreateWorkspaceDto } from '../workspaces/workspaces.dto.js';
import { ApplicantOk, CurrentPrincipal, PlatformAdmin, SessionOnly, UnverifiedOk } from './access.decorator.js';
import { PlatformRequestsService } from './platform-requests.service.js';
import type { Principal } from './principal.js';

class WorkspaceRequestDto extends CreateWorkspaceDto {
  @ApiPropertyOptional({ minimum: 0, description: 'Number of previous applications by this owner for the same trimmed name, including closed requests.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedCount?: number;

  @ApiPropertyOptional({ maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: vmsg('maxLength') })
  justification?: string;
}

class PlatformDecisionDto {
  @ApiProperty({ enum: ['approved', 'rejected'] })
  @IsIn(['approved', 'rejected'])
  decision!: 'approved' | 'rejected';

  @ApiProperty({ maxLength: 2000 })
  @IsString()
  @Matches(/\S/)
  @MaxLength(2000, { message: vmsg('maxLength') })
  reason!: string;
}

@ApiTags('auth')
@Controller('v1/platform-requests')
@CachePolicy('no-store')
@SessionOnly()
export class PlatformRequestsController {
  constructor(private readonly requests: PlatformRequestsService) {}

  @Post('workspace-creation')
  @Returns('PlatformRequestResponse')
  @ApiOperation({ summary: 'Request a new workspace as its founding admin' })
  create(@CurrentPrincipal() actor: Principal, @Body() dto: WorkspaceRequestDto) {
    return this.requests.submit(actor, dto.name, dto.justification, dto.expectedCount);
  }

  @Get()
  @PlatformAdmin()
  @Returns('RequestInboxResponse')
  @ApiOperation({ summary: 'Registration and creation review queue with decision history' })
  list(@CurrentPrincipal() actor: Principal) {
    return this.requests.list(actor);
  }

  @Get('registration')
  @UnverifiedOk()
  @ApplicantOk()
  @Returns('PlatformRequestResponse')
  @ApiOperation({ summary: 'Resume my latest registration status after reloading a restricted session' })
  registration(@CurrentPrincipal() actor: Principal) {
    return this.requests.registration(actor);
  }

  @Get(':id')
  @UnverifiedOk()
  @ApplicantOk()
  @Returns('PlatformRequestResponse')
  @ApiOperation({ summary: 'Read your own registration or workspace creation request' })
  status(@CurrentPrincipal() actor: Principal, @Param('id', ParseUuidPipe) id: string) {
    return this.requests.status(actor, id);
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  @UnverifiedOk()
  @ApplicantOk()
  @Returns('PlatformRequestResponse')
  @ApiOperation({ summary: 'Withdraw your own pending platform request' })
  withdraw(@CurrentPrincipal() actor: Principal, @Param('id', ParseUuidPipe) id: string) {
    return this.requests.withdraw(actor, id);
  }

  @Get(':id/review')
  @PlatformAdmin()
  @Returns('PlatformRequestResponse')
  @ApiOperation({ summary: 'Review a registration or workspace creation request as a platform admin' })
  review(@CurrentPrincipal() actor: Principal, @Param('id', ParseUuidPipe) id: string) {
    return this.requests.status(actor, id, true);
  }

  @Post(':id/decision')
  @HttpCode(200)
  @PlatformAdmin()
  @Returns('PlatformRequestResponse')
  @ApiOperation({ summary: 'Approve or reject a platform request with a reason' })
  decide(@CurrentPrincipal() actor: Principal, @Param('id', ParseUuidPipe) id: string, @Body() dto: PlatformDecisionDto) {
    return this.requests.decide(actor, id, dto.decision, dto.reason);
  }
}

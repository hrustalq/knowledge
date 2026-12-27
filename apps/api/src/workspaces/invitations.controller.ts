import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { AuthSessionResponse, InvitationEntryResponse, InvitationReviewResponse, WorkspaceInvitationsResponse } from '@knowledge/contracts';
import { Access, ClosedApplicantOk, CurrentPrincipal, Public, SessionOnly, UnverifiedOk } from '../auth/access.decorator.js';
import { AuthRateLimit, AuthRateLimitGuard } from '../auth/auth-rate-limit.guard.js';
import type { Principal } from '../auth/principal.js';
import { setSessionCookie } from '../auth/session-cookie.js';
import { requestMeta } from '../common/client-ip.js';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe } from '../common/validation.js';
import type { Env } from '../config/env.js';
import { t } from '../i18n/t.js';
import { AcceptInvitationDto, CreateInvitationDto, InvitationSignupDto, InvitationTokenDto } from './invitations.dto.js';
import { InvitationsService } from './invitations.service.js';

// The global DTO whitelist silently strips extras. Reject attempts to choose
// the grant or destination, even when the token itself is valid.
function tokenOnly(req: Request, dto: InvitationTokenDto, fields: string[] = []) {
  if (Object.keys(req.query).length || Object.keys(req.body).some(k => k !== 'token' && !fields.includes(k))) {
    throw new BadRequestException(t('error.validationFailed'));
  }
  return dto.token;
}

@ApiTags('workspaces')
@CachePolicy('no-store')
@Controller('v1')
export class InvitationsController {
  constructor(private readonly invitations: InvitationsService, private readonly config: ConfigService<Env, true>) {}

  @Get('workspaces/:id/invitations')
  @Access('admin', 'workspace', { fresh: true })
  @SessionOnly()
  @Returns('WorkspaceInvitationsResponse')
  @ApiOperation({ summary: 'List pending invitations without credentials' })
  list(@Param('id', ParseUuidPipe) id: string): Promise<WorkspaceInvitationsResponse> {
    return this.invitations.list(id);
  }

  @Post('workspaces/:id/invitations')
  @Access('admin', 'workspace', { fresh: true })
  @SessionOnly()
  @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit('invitation')
  @Returns('WorkspaceInvitationsResponse')
  @ApiOperation({ summary: 'Mail a fixed workspace invitation, replacing any pending link for this address' })
  create(@CurrentPrincipal() principal: Principal, @Param('id', ParseUuidPipe) id: string, @Body() dto: CreateInvitationDto): Promise<WorkspaceInvitationsResponse> {
    return this.invitations.create(principal, id, dto);
  }

  @Delete('workspaces/:id/invitations/:invitationId')
  @Access('admin', 'workspace', { fresh: true })
  @SessionOnly()
  @Returns('WorkspaceInvitationsResponse')
  @ApiOperation({ summary: 'Revoke an outstanding workspace invitation' })
  revoke(@Param('id', ParseUuidPipe) id: string, @Param('invitationId', ParseUuidPipe) invitationId: string): Promise<WorkspaceInvitationsResponse> {
    return this.invitations.revoke(id, invitationId);
  }

  @Post('invitations/entry')
  @HttpCode(200)
  @Public()
  @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit('discover')
  @Returns('InvitationEntryResponse')
  @ApiOperation({ summary: 'Sign-in options for a mailed invitation' })
  entry(@Body() dto: InvitationTokenDto, @Req() req: Request): Promise<InvitationEntryResponse> {
    return this.invitations.entry(tokenOnly(req, dto));
  }

  @Post('invitations/reauth')
  @ClosedApplicantOk()
  @HttpCode(200)
  @SessionOnly()
  @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit('discover')
  @Returns('InvitationEntryResponse')
  @ApiOperation({ summary: 'Refresh sign-in options for the verified recipient, including after acceptance' })
  reauth(@CurrentPrincipal() principal: Principal, @Body() dto: InvitationTokenDto, @Req() req: Request): Promise<InvitationEntryResponse> {
    return this.invitations.reauth(principal, tokenOnly(req, dto));
  }

  @Post('invitations/signup')
  @Public()
  @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit('signup')
  @Returns('AuthSessionResponse')
  @ApiOperation({ summary: 'Register the invited address, without accepting the grant' })
  async signup(@Body() dto: InvitationSignupDto, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<AuthSessionResponse> {
    tokenOnly(req, dto, ['email', 'displayName', 'password']);
    const issued = await this.invitations.signup(dto, requestMeta(req));
    return setSessionCookie(res, issued, this.config.get('WEB_BASE_URL', { infer: true }));
  }

  @Post('invitations/prepare-verification')
  @ClosedApplicantOk()
  @HttpCode(204)
  @SessionOnly()
  @UnverifiedOk()
  @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit('verify')
  @ApiOperation({ summary: 'Continue verification as an invitee without applying the direct signup default' })
  prepareVerification(@CurrentPrincipal() principal: Principal, @Body() dto: InvitationTokenDto, @Req() req: Request): Promise<void> {
    return this.invitations.prepareVerification(principal, tokenOnly(req, dto));
  }

  @Post('invitations/review')
  @ClosedApplicantOk()
  @HttpCode(200)
  @SessionOnly()
  @Returns('InvitationReviewResponse')
  @ApiOperation({ summary: 'Check identity and sign-in policy before previewing a workspace grant' })
  review(@CurrentPrincipal() principal: Principal, @Body() dto: InvitationTokenDto, @Req() req: Request): Promise<InvitationReviewResponse> {
    return this.invitations.resolve(principal, tokenOnly(req, dto), false);
  }

  @Post('invitations/accept')
  @ClosedApplicantOk()
  @HttpCode(200)
  @SessionOnly()
  @Returns('InvitationReviewResponse')
  @ApiOperation({ summary: 'Accept the stored role once and resolve the currently permitted destination' })
  accept(@CurrentPrincipal() principal: Principal, @Body() dto: AcceptInvitationDto, @Req() req: Request): Promise<InvitationReviewResponse> {
    return this.invitations.resolve(principal, tokenOnly(req, dto, ['reviewId']), true, dto.reviewId);
  }
}

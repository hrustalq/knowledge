import { Body, Controller, Get, HttpCode, NotFoundException, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeEndpoint, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { SESSION_COOKIE, type AuthSessionResponse, type SsoDiscoverResponse, type SsoExchangeResponse, type SsoProvidersResponse } from '@knowledge/contracts';
import { Public } from '../access.decorator.js';
import { AuthRateLimit, AuthRateLimitGuard } from '../auth-rate-limit.guard.js';
import { readCookie } from '../../common/cookies.js';
import { requestMeta } from '../../common/client-ip.js';
import { t } from '../../i18n/t.js';
import { LdapLoginDto, SsoDiscoverDto, SsoExchangeDto } from './identity-providers.dto.js';
import type { Env } from '../../config/env.js';
import { SsoEnabledGuard } from './sso-enabled.guard.js';
import { SsoFlowService } from './sso-flow.service.js';
import { Returns } from '../../common/returns.decorator.js';
import { clearSsoFlowCookie, readSsoFlowCookie, setSessionCookie, setSsoFlowCookie } from '../session-cookie.js';
import { CachePolicy } from '../../common/http-cache.js';

/**
 * The login page's one SSO probe (#75), outside `SsoEnabledGuard` (#645): it
 * answers `enabled: false` with SSO off instead of a 404, which every visit to
 * `/login` printed as a console error. Password and signup options remain
 * available even with SSO off.
 */
@ApiTags('auth')
@CachePolicy('no-store')
@Controller('v1/auth')
export class SsoProvidersController {
  constructor(private readonly sso: SsoFlowService) {}

  @Public()
  @Get('sso/providers')
  @Returns('SsoProvidersResponse')
  @ApiQuery({ name: 'workspaceId', required: false, description: 'Workspace ID for a signed-in member reauthenticating' })
  @ApiOperation({ summary: 'Platform-wide login buttons plus workspace buttons for a live member session. `enabled: false` when SSO is off' })
  async providers(@Req() req: Request, @Query('workspaceId') workspaceId?: string): Promise<SsoProvidersResponse> {
    // An explicit credential takes precedence over any ambient cookie.
    const header = req.headers.authorization;
    const token = header === undefined ? readCookie(req.headers.cookie, SESSION_COOKIE) : header.match(/^Bearer (.+)$/)?.[1].trim();
    return this.sso.loginProviders(workspaceId, token ?? undefined);
  }
}

/**
 * Anonymous SSO sign-in routes (#75). `@Public()` because the caller has no
 * session yet; what authenticates the callback is the server-side login
 * transaction its `state` names. The redirect legs always answer a redirect —
 * a browser that has just come back from an IdP needs to land somewhere, and
 * a JSON error would strand it on a blank page.
 */
@ApiTags('auth')
// Sessions, keys and sign-in answers carry credentials: never kept (#472).
@CachePolicy('no-store')
@Controller('v1/auth')
@UseGuards(SsoEnabledGuard)
export class SsoController {
  constructor(
    private readonly sso: SsoFlowService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Public()
  @HttpCode(200)
  @Post('sso/discover')
  @Returns('SsoDiscoverResponse')
  @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit('discover')
  @ApiOperation({ summary: "Email-first sign-in: the providers that assert this address's domain (never whether an account exists)" })
  discover(@Body() dto: SsoDiscoverDto): Promise<SsoDiscoverResponse> {
    return this.sso.discover(dto.email);
  }

  @Public()
  @HttpCode(200)
  @Post('sso/exchange')
  @Returns('SsoExchangeResponse')
  @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit('exchange')
  @ApiOperation({ summary: 'Trade the single-use code from /auth/sso/complete for the HttpOnly kn_token session cookie' })
  async exchange(
    @Body() dto: SsoExchangeDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SsoExchangeResponse> {
    const web = this.config.get('WEB_BASE_URL', { infer: true });
    const issued = await this.sso.exchange(dto.code, requestMeta(req), readSsoFlowCookie(req));
    clearSsoFlowCookie(res, web);
    return setSessionCookie(res, issued, web);
  }

  /** The flow cookie outlives the state (start → callback) by the exchange's window. */
  private flowCookie(res: Response): string {
    return setSsoFlowCookie(res, this.config.get('WEB_BASE_URL', { infer: true }), this.config.get('AUTH_SSO_STATE_TTL_SEC', { infer: true }) + 120);
  }

  @Public()
  @Get('oidc/:providerId/start')
  @ApiExcludeEndpoint()
  async start(
    @Param('providerId') providerId: string,
    @Res() res: Response,
    @Query('returnTo') returnTo?: string,
  ): Promise<void> {
    res.redirect(await this.sso.start(providerId, returnTo, this.flowCookie(res)));
  }

  @Public()
  @Get('oidc/:providerId/callback')
  @ApiExcludeEndpoint()
  async callback(@Param('providerId') providerId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const query = new URL(req.originalUrl, 'http://callback.invalid').searchParams;
    res.redirect(await this.sso.callback(providerId, query, requestMeta(req)));
  }

  @Public()
  @Get('saml/:providerId/start')
  @ApiExcludeEndpoint()
  async samlStart(
    @Param('providerId') providerId: string,
    @Res() res: Response,
    @Query('returnTo') returnTo?: string,
  ): Promise<void> {
    res.redirect(await this.sso.samlStart(providerId, returnTo, this.flowCookie(res)));
  }

  /** The IdP's HTTP-POST binding. 303, so the browser follows with a GET rather than re-posting. */
  @Public()
  @Post('saml/:providerId/acs')
  @ApiExcludeEndpoint()
  async samlAcs(
    @Param('providerId') providerId: string,
    @Body() body: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    res.redirect(303, await this.sso.samlAcs(providerId, body ?? {}, requestMeta(req)));
  }

  /**
   * OIDC Back-Channel Logout 1.0: the IdP posts `logout_token` here when a
   * session ends there. 200 when accepted, 400 `invalid_request` otherwise;
   * never cached, per §2.8. Authenticated by the token's signature alone.
   */
  @Public()
  @Post('oidc/:providerId/backchannel-logout')
  @ApiExcludeEndpoint()
  async backchannelLogout(
    @Param('providerId') providerId: string,
    @Body() body: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const token = typeof body?.logout_token === 'string' ? body.logout_token : '';
    const ok = await this.sso.backchannelLogout(providerId, token, requestMeta(req));
    res.setHeader('Cache-Control', 'no-store');
    if (ok) res.status(200).end();
    else res.status(400).json({ error: 'invalid_request' });
  }

  @Public()
  @HttpCode(200)
  @Post('ldap/:providerId/login')
  @Returns('AuthSessionResponse')
  @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit('ldap')
  @ApiOperation({
    summary: 'Sign in with a directory username and password (AUTH_LDAP_ENABLED). Wrong username and wrong password answer the same 401',
  })
  async ldapLogin(
    @Param('providerId') providerId: string,
    @Body() dto: LdapLoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthSessionResponse> {
    const issued = await this.sso.ldapLogin(providerId, dto.username, dto.password, requestMeta(req));
    return setSessionCookie(res, issued, this.config.get('WEB_BASE_URL', { infer: true }));
  }

  /** Our SP metadata, which is also our entity ID: public by nature, it holds only our certificate. */
  @Public()
  @Get('saml/:providerId/metadata')
  @ApiExcludeEndpoint()
  async samlMetadata(@Param('providerId') providerId: string, @Res() res: Response): Promise<void> {
    const xml = await this.sso.samlMetadata(providerId);
    if (!xml) throw new NotFoundException(t('error.sso.providerNotFound'));
    res.type('application/samlmetadata+xml').send(xml);
  }
}

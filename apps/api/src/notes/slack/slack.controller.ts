import { Controller, Delete, Get, HttpCode, Post, Query, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeEndpoint, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { NoteProviderCheckResponse, NoteSlackAuthorizeResponse, NoteSlackLinkResponse } from '@knowledge/contracts';
import { oauthLandingPath } from '@knowledge/contracts';
import { CurrentPrincipal, Public, SessionOnly } from '../../auth/access.decorator.js';
import type { Principal } from '../../auth/principal.js';
import { startedInThisBrowser } from '../../auth/oauth-callback-binding.js';
import { TokenAuthService } from '../../auth/token-auth.service.js';
import { Returns } from '../../common/returns.decorator.js';
import { safeReturnTo } from '../../common/safe-return-to.js';
import type { Env } from '../../config/env.js';
import { NotesService } from '../notes.service.js';
import { SlackOauthService } from './slack-oauth.service.js';

/**
 * A person's own Slack grant (#1493, docs/features/88 § Ingestion). Every
 * session route acts on `principal.userId` and takes no user id, so there is no
 * parameter to point at somebody else.
 *
 * **Under `v1/slack`, not `v1/notes/slack`.** `NotesController` declares
 * `@Get(':id')` first and Nest matches in declaration order, so a status read
 * on `/v1/notes/slack` would be answered by the UUID pipe's 400 instead of this
 * controller. The notes module owns these routes; the notes path segment does
 * not.
 *
 * The three session routes are `@SessionOnly()` and ask `assertEnabled` first:
 * a switched-off notes owner gets the bare 404 every notes route gives, and a
 * `kn_` key cannot connect an account. The callback checks only the
 * `NOTES_ENABLED` ceiling — a signed state cannot exist for a person whose own
 * switch is off, because `authorize` refused to mint one.
 */
@ApiTags('notes')
@Controller('v1/slack')
export class SlackController {
  constructor(
    private readonly oauth: SlackOauthService,
    private readonly notes: NotesService,
    private readonly config: ConfigService<Env, true>,
    private readonly tokenAuth: TokenAuthService,
  ) {}

  @Get()
  @Returns('NoteSlackLinkResponse')
  @SessionOnly()
  @ApiOperation({ summary: 'Whether connecting Slack is offered and whether my Slack account is connected' })
  async status(@CurrentPrincipal() principal: Principal): Promise<NoteSlackLinkResponse> {
    await this.notes.assertEnabled(principal);
    return this.oauth.status(principal.userId);
  }

  /** `url` is null when the deployment has no Slack app configured; the card shows the feature as off. */
  @Get('authorize')
  @Returns('NoteSlackAuthorizeResponse')
  @SessionOnly()
  @ApiOperation({ summary: 'The Slack authorization URL to connect (or reconnect) my account' })
  @ApiQuery({ name: 'returnTo', required: false })
  async authorize(@CurrentPrincipal() principal: Principal, @Query('returnTo') returnTo?: string): Promise<NoteSlackAuthorizeResponse> {
    await this.notes.assertEnabled(principal);
    return { url: this.oauth.authorizeUrl(principal.userId, safeReturnTo(returnTo, '/notes')) };
  }

  /** Idempotent: a second disconnect is still a 204, and it never touches another person's row or a note. */
  @Delete()
  @HttpCode(204)
  @SessionOnly()
  @ApiOperation({ summary: 'Disconnect my Slack account; the grant is deleted, no note is touched' })
  async unlink(@CurrentPrincipal() principal: Principal): Promise<void> {
    await this.notes.assertEnabled(principal);
    await this.oauth.unlink(principal.userId);
  }

  /**
   * The card's *test* (#1494): read the account back through the stored grant.
   *
   * A session route that answers a **result**, never an error: a refused or
   * lapsed grant is 200 with `ok: false` and one sentence, because a 5XX would
   * tell the person the app is broken when only their grant is. No user id
   * parameter — the grant is the caller's own.
   */
  @Post('check')
  @HttpCode(200)
  @Returns('NoteProviderCheckResponse')
  @SessionOnly()
  @ApiOperation({ summary: 'Test my Slack grant by reading the account back from Slack' })
  async check(@CurrentPrincipal() principal: Principal): Promise<NoteProviderCheckResponse> {
    await this.notes.assertEnabled(principal);
    return this.oauth.check(principal.userId);
  }

  /**
   * Where Slack sends the browser back. `@Public()` because it is a redirect
   * from slack.com with no session of ours: the signed state is the whole
   * authentication, and `startedInThisBrowser` (#1095) binds it to the browser
   * that started the flow. Always a redirect, so the person lands somewhere,
   * and a forged state learns nothing about why.
   */
  @Get('callback')
  @Public()
  @ApiExcludeEndpoint()
  async callback(@Req() req: Request, @Res() res: Response, @Query('state') rawState?: string, @Query('code') code?: string): Promise<void> {
    const web = this.config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
    if (!this.config.get('NOTES_ENABLED', { infer: true })) {
      res.redirect(`${web}${oauthLandingPath('slack', 'error')}`);
      return;
    }
    const state = rawState ? this.oauth.verify(rawState) : null;
    // A forged state, or a browser other than the starter's: nothing stored, so
    // nobody's Slack account is connected as someone else's.
    if (!state || !(await startedInThisBrowser(this.tokenAuth, req, state.userId))) {
      res.redirect(`${web}${oauthLandingPath('slack', 'error', state?.returnTo)}`);
      return;
    }
    // No code: the person declined on Slack's consent screen.
    const outcome = code ? await this.oauth.completeAuthorization(state, code) : 'auth-failed';
    res.redirect(`${web}${oauthLandingPath('slack', outcome, state.returnTo)}`);
  }
}

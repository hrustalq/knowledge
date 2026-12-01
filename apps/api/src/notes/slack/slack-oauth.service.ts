import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Credential } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { NoteProviderCheckResponse, NoteSlackLinkResponse } from '@knowledge/contracts';
import { decryptSecret, encryptSecret, parseKey } from '../../ai/secret-box.js';
import { slots } from '../../ai/secret-slots.js';
import type { Env } from '../../config/env.js';
import { signState, verifyState, type OauthState } from '../../connectors/github/github-jwt.js';
import { t } from '../../i18n/t.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { authorizeUrl, exchange, refresh, userInfo, type SlackTokenResponse, type SlackUser } from './slack.client.js';

/**
 * A person's own Slack grant (#1493, docs/features/88 § Ingestion).
 *
 * The grant is the person's `credentials` row and never a workspace
 * connection: a note has no workspace (*The rule*), and `connections` requires
 * one, so a workspace-scoped token would hand a personal note to a workspace.
 * It is stored exactly as the Zoom grant is — `provider: 'slack'`,
 * `method: 'oauth'`, `site: null` — and `CredentialsService.list` filters to
 * `CONNECTION_PROVIDERS`, which deliberately does not name Slack: the row is a
 * sign-in the notes feature reads, not an account the connectors page shows.
 *
 * One row per person. Connecting again replaces the row rather than adding a
 * second: Slack keeps one user token per app per person, and two copies could
 * only disagree about which is live.
 *
 * **The identity is the token answer's, not a second call.** `oauth.v2.access`
 * already names the team and the authorising person (`team.id`,
 * `authed_user.id`), so `accountId` is `"<team>:<person>"`; `users.info` is
 * read only for the label. `users.identity` would need `identity.basic`, a
 * scope this app does not request, and would answer 403 on every connect.
 *
 * **The token carries no expiry.** With only user scopes the exchange answers
 * `authed_user.access_token` and no `expires_in`, and the row stores
 * `expiresAt: null`; a `refresh_token` exists only when the app turns rotation
 * on, which this repo does not. `tokenFor` therefore hands the stored token out
 * without a lease: a refused token on a row with no refresh token is `null` at
 * once, because a 30-second wait for a refresh that cannot happen would only
 * delay a delivery that cannot succeed. The guarded lease is kept for the
 * rotation case, where a second refresh with the rotated-away token would be
 * refused and read as a dead grant.
 */

/** A Slack grant's credential; the account is Slack's `team:user` pair. */
const SLACK_GRANT = { provider: 'slack', method: 'oauth' } as const;

/** How long a refresh may hold the lease, and so how long a loser waits for it. */
const LEASE_MS = 30_000;
const WAIT_STEP_MS = 250;
/** A round trip through a browser, not a session. */
const STATE_TTL_SECONDS = 600;
/** The label's ceiling, matching `accountLabel`'s own use (a name, not a transcript). */
const LABEL_MAX = 200;

/**
 * What a Slack round trip carries. `workspaceId` is the literal `null`: notes
 * have no workspace, and the shared codec accepts `null` for exactly this
 * reason (a state that omits the field is refused by `verifyState`).
 */
export interface SlackOauthState extends OauthState {
  workspaceId: null;
}

@Injectable()
export class SlackOauthService {
  private readonly logger = new Logger(SlackOauthService.name);
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly key: Buffer | null;

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
  ) {
    this.clientId = this.config.get('SLACK_CLIENT_ID', { infer: true }).trim();
    this.clientSecret = this.config.get('SLACK_CLIENT_SECRET', { infer: true }).trim();
    this.key = parseKey(this.config.get('SETTINGS_ENCRYPTION_KEY', { infer: true }));
    if (this.clientId && !this.configured) {
      this.logger.warn('Slack needs SLACK_CLIENT_SECRET and SETTINGS_ENCRYPTION_KEY too; connecting an account is not offered');
    }
  }

  /** An empty client id is the off switch; a token that cannot be sealed is never stored. */
  get configured(): boolean {
    return Boolean(this.clientId && this.clientSecret && this.key);
  }

  /**
   * Derived, so it matches the app's registration byte for byte with one fewer
   * env var. Register `${API_PUBLIC_URL}/v1/slack/callback`.
   */
  redirectUri(): string {
    return `${this.config.get('API_PUBLIC_URL', { infer: true }).replace(/\/+$/, '')}/v1/slack/callback`;
  }

  /**
   * The URL to send the browser to, or null when Slack is not configured. The
   * scopes are user scopes and travel in `user_scope`; a `scope` parameter
   * would ask for bot scopes this app has no user for.
   */
  authorizeUrl(userId: string, returnTo: string): string | null {
    if (!this.configured) return null;
    const state: SlackOauthState = {
      workspaceId: null,
      userId,
      returnTo,
      nonce: randomUUID(),
      exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS,
    };
    return authorizeUrl(this.clientId, this.redirectUri(), signState(state, this.key!));
  }

  /**
   * Null for a forged, malformed or expired state — and for a state another
   * flow signed. GitHub, Figma, Plaud and Zoom states carry a workspace id (or,
   * for Zoom, its own `null` shape); a Slack state is `null` too, and this
   * check is the same one Zoom's service makes.
   */
  verify(raw: string): SlackOauthState | null {
    if (!this.key) return null;
    const state = verifyState<SlackOauthState>(raw, this.key);
    return state?.workspaceId === null ? state : null;
  }

  /**
   * Exchanges the code, identifies the account and stores the grant as the
   * caller's credential. An outcome rather than a throw: the caller is a public
   * callback whose only honest answer is a redirect.
   *
   * A failed exchange, a team or person the answer does not name, or a token
   * that cannot be sealed stores nothing — not a half row. A failed label
   * lookup is not a failed connect: the identity came with the token answer, so
   * the row is stored with no label and 7.5's card renders the account as
   * connected. A replayed state fails at the exchange because its code is spent.
   */
  async completeAuthorization(state: SlackOauthState, code: string): Promise<'connected' | 'auth-failed'> {
    if (!this.configured) return 'auth-failed';
    const token = await exchange(this.clientId, this.clientSecret, code, this.redirectUri());
    const accessToken = token?.authed_user?.access_token ?? token?.access_token;
    const person = token?.authed_user?.id?.trim() ?? '';
    const team = token?.team?.id?.trim() ?? '';
    if (!token || !accessToken || !person || !team) return 'auth-failed';
    const accountId = `${team}:${person}`;
    const accountLabel = await this.labelOf(accessToken, person);

    await this.prisma.$transaction(async (tx) => {
      const held = await tx.credential.findFirst({ where: { ...SLACK_GRANT, userId: state.userId }, orderBy: { createdAt: 'asc' } });
      if (held) {
        await tx.credential.update({
          where: { id: held.id },
          // A reconnect clears any lease a dead refresh left behind: the new pair needs no guard.
          data: { accountId, accountLabel, site: null, ...this.sealed(token, held), refreshingUntil: null },
        });
      } else {
        // The id is picked before sealing: the envelope's slot names its own row (#1106).
        const id = randomUUID();
        await tx.credential.create({
          data: {
            id,
            ...SLACK_GRANT,
            userId: state.userId,
            site: null,
            accountId,
            accountLabel,
            ...this.sealed(token, { id }),
            refreshingUntil: null,
          },
        });
      }
    });
    return 'connected';
  }

  /**
   * What a settings card reads: whether connecting is offered, whether it is
   * done, and what the account is called. Never a token.
   *
   * `expiresAt` is always null: a user token has no lifetime here (see the
   * class note), and the field is kept so the card reads both grants alike.
   */
  async status(userId: string): Promise<NoteSlackLinkResponse> {
    const row = this.configured ? await this.own(userId) : null;
    return {
      available: this.configured,
      connected: Boolean(row),
      accountLabel: row?.accountLabel ?? null,
      expiresAt: null,
    };
  }

  /**
   * A usable access token for the person's Slack grant. Null = not connected,
   * or a grant Slack refused with no refresh token to replace it.
   *
   * A token that differs from `rejected` is answered as stored, whatever its
   * age: Slack gives no expiry unless the app turns rotation on, and inventing
   * one would make a working grant read as dead. Only a token Slack just
   * refused takes the lease, and only a row holding a refresh token can take it
   * — otherwise the answer is `null` at once, not after a wait.
   */
  async tokenFor(userId: string, rejected?: string): Promise<string | null> {
    if (!this.configured) return null;
    for (let waited = 0; waited <= LEASE_MS; waited += WAIT_STEP_MS) {
      const row = await this.own(userId);
      if (!row) return null;
      const token = decryptSecret(row.secret, this.key, slots.credential(row, 'secret'));
      if (token && token !== rejected) return token;
      if (lapsed(row)) return null;

      // The one guarded statement: whoever still sees this token, with no live
      // lease, refreshes. Matching the ciphertext makes it a compare-and-swap,
      // which matters here: a second refresh with the rotated-away token would
      // be refused and read as a lapsed grant.
      const now = new Date();
      const { count } = await this.prisma.credential.updateMany({
        where: { id: row.id, secret: row.secret, OR: [{ refreshingUntil: null }, { refreshingUntil: { lt: now } }] },
        data: { refreshingUntil: new Date(now.getTime() + LEASE_MS) },
      });
      if (count === 1) return this.refresh(row);
      await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
    }
    return null;
  }

  /**
   * Forgets the grant. Slack's revocation endpoint is not called — Plaud's and
   * Zoom's `unlink` do not revoke upstream either, and a token we no longer
   * hold cannot be used by us; the grant stays listed in the person's Slack app
   * until it is removed there or its token dies.
   */
  async unlink(userId: string): Promise<void> {
    await this.prisma.credential.deleteMany({ where: { ...SLACK_GRANT, userId } });
  }

  /**
   * The card's *test* (#1494): read the account back through the stored grant,
   * and answer a result rather than throw.
   *
   * The identity is the row's own `accountId` (`<team>:<person>`), because
   * `users.info` names a person and the token alone does not — the same call
   * the connect used for the label. A refused token goes back to `tokenFor`
   * once; without a stored refresh token that answers null at once rather than
   * waiting on a lease nothing can renew. A missing grant, a second refusal and
   * an unreachable Slack are all `ok: false` with one sentence.
   */
  async check(userId: string): Promise<NoteProviderCheckResponse> {
    try {
      const row = this.configured ? await this.own(userId) : null;
      const person = row ? personOf(row.accountId) : null;
      if (!row || !person) return this.checkFailed();

      const token = await this.tokenFor(userId);
      if (!token) return this.checkFailed();
      const account = await userInfo(token, person);
      if (account) return { ok: true, accountLabel: this.labelFrom(account) ?? row.accountLabel, message: null };

      // Slack refused that token: hand it back once so `tokenFor` refreshes it,
      // and read the account again with the new one. An unchanged answer is the
      // refusal — the row has no refresh token to spend.
      const refreshed = await this.tokenFor(userId, token);
      if (!refreshed || refreshed === token) return this.checkFailed();
      const second = await userInfo(refreshed, person);
      return second
        ? { ok: true, accountLabel: this.labelFrom(second) ?? row.accountLabel, message: null }
        : this.checkFailed();
    } catch {
      // An outage, a timeout, a malformed answer: the same result. The check's
      // whole promise is that it answers, so nothing below it may escape.
      return this.checkFailed();
    }
  }

  // --- internals

  /** The one refusal shape: no account, no id, one sentence naming the provider. */
  private checkFailed(): NoteProviderCheckResponse {
    return { ok: false, accountLabel: null, message: t('error.note.providerCheckFailed', { provider: 'Slack' }) };
  }

  private own(userId: string): Promise<Credential | null> {
    return this.prisma.credential.findFirst({ where: { ...SLACK_GRANT, userId }, orderBy: { createdAt: 'asc' } });
  }

  /** Holds the lease; releases it on failure so the next caller can try. */
  private async refresh(row: Credential): Promise<string | null> {
    const refreshToken = decryptSecret(row.refreshSecret, this.key, slots.credential(row, 'refresh_secret'));
    const body = refreshToken ? await refresh(this.clientId, this.clientSecret, refreshToken) : null;
    const accessToken = body?.authed_user?.access_token ?? body?.access_token;
    if (!body || !accessToken) {
      await this.prisma.credential.updateMany({ where: { id: row.id }, data: { refreshingUntil: null } });
      return null;
    }
    await this.prisma.credential.update({ where: { id: row.id }, data: { ...this.sealed(body, row), refreshingUntil: null } });
    return accessToken;
  }

  /**
   * The access token, sealed, and a refresh token only when Slack sent one.
   * `expiresAt` is null on every write: this grant has no lifetime to store, and
   * `null` is what the card and `tokenFor` both read as "no expiry to watch".
   * A reconnect that sends no refresh token clears a stale one rather than
   * keeping a value the new grant cannot use.
   */
  private sealed(token: SlackTokenResponse, row: { id: string }) {
    // Slack answers a rotation-enabled exchange with the refresh token at the
    // top level; a user-token answer may name it under `authed_user`, so both
    // shapes are read and either one is sealed.
    const refreshToken = token.refresh_token ?? token.authed_user?.refresh_token;
    return {
      secret: encryptSecret(token.authed_user?.access_token ?? token.access_token!, this.key, slots.credential(row, 'secret')),
      expiresAt: null,
      refreshSecret: refreshToken ? encryptSecret(refreshToken, this.key, slots.credential(row, 'refresh_secret')) : null,
    };
  }

  /** `users.info` for the label only: `profile.real_name`, else `profile.email`, else `name`. */
  private async labelOf(accessToken: string, userId: string): Promise<string | null> {
    return this.labelFrom(await userInfo(accessToken, userId));
  }

  /** The label rule itself, so a check's answer and a stored row cannot disagree. */
  private labelFrom(answer: SlackUser | null): string | null {
    const profile = answer?.user?.profile;
    const label = (profile?.real_name || profile?.email || answer?.user?.name || '').trim();
    return label ? label.slice(0, LABEL_MAX) : null;
  }
}

/**
 * Only a missing refresh token is lapsed. Slack's user token has no readable
 * expiry and no expiry at all unless rotation is on, so unlike Zoom there is no
 * date to compare and no second signal to fall back on.
 */
function lapsed(row: Pick<Credential, 'refreshSecret'>): boolean {
  return !row.refreshSecret;
}

/**
 * The person half of the stored `<team>:<person>` account id, or null when
 * either half is missing. A grant is only ever written with both, so a row that
 * fails this is one nothing can identify — refused rather than guessed at, and
 * never a `users.info` call for a person without a team.
 */
function personOf(accountId: string | null): string | null {
  const at = accountId?.indexOf(':') ?? -1;
  const team = at <= 0 ? '' : accountId!.slice(0, at).trim();
  const person = at < 0 ? '' : accountId!.slice(at + 1).trim();
  return team && person ? person : null;
}

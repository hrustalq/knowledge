import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Credential } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { NoteProviderCheckResponse, NoteZoomLinkResponse } from '@knowledge/contracts';
import { blankToNull } from '@knowledge/utils/blank-to-null';
import { decryptSecret, encryptSecret, parseKey } from '../../ai/secret-box.js';
import { slots } from '../../ai/secret-slots.js';
import type { Env } from '../../config/env.js';
import { signState, verifyState, type OauthState } from '../../connectors/github/github-jwt.js';
import { t } from '../../i18n/t.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { authorizeUrl, exchange, me, refresh, type ZoomTokenResponse, type ZoomUser } from './zoom.client.js';

/**
 * A person's own Zoom grant (#1490, docs/features/88 § Ingestion).
 *
 * The grant is the person's `credentials` row and never a workspace
 * connection: a note has no workspace (*The rule*), and `connections` requires
 * one, so a workspace-scoped token would hand a personal note to a workspace.
 * It is stored exactly as Plaud's sign-in is — `provider: 'zoom'`,
 * `method: 'oauth'`, `site: null` — and `CredentialsService.list` filters to
 * `CONNECTION_PROVIDERS`, which deliberately does not name Zoom: the row is a
 * sign-in the notes feature reads, not an account the connectors page shows.
 *
 * One row per person. Connecting again replaces the row rather than adding a
 * second, because Zoom keeps one refresh token per app per user and two copies
 * would revoke each other.
 *
 * Zoom rotates the refresh token on every refresh and the old one dies with
 * it, so a refresh is single-flight: one guarded update takes a lease on
 * `refreshingUntil`, and a loser waits and re-reads (the Figma/Plaud shape,
 * #557/#864). 7.2 and 7.3 call `tokenFor` and never refresh on their own.
 */

/** A Zoom grant's credential; the account is the Zoom user id. */
const ZOOM_GRANT = { provider: 'zoom', method: 'oauth' } as const;

/** Access tokens live an hour; renewing a few minutes early keeps a download from outliving one. */
const RENEW_MARGIN_MS = 5 * 60_000;
/** How long a refresh may hold the lease, and so how long a loser waits for it. */
const LEASE_MS = 30_000;
const WAIT_STEP_MS = 250;
/** A round trip through a browser, not a session. */
const STATE_TTL_SECONDS = 600;
/** Zoom's own answer when it names no lifetime; its access tokens are an hour. */
const DEFAULT_EXPIRES_IN_SECONDS = 3_600;

/**
 * What a Zoom round trip carries. `workspaceId` is the literal `null`: notes
 * have no workspace, and the shared codec accepts `null` for exactly this
 * reason (a state that omits the field is refused by `verifyState`).
 */
export interface ZoomOauthState extends OauthState {
  workspaceId: null;
}

@Injectable()
export class ZoomOauthService {
  private readonly logger = new Logger(ZoomOauthService.name);
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly key: Buffer | null;

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
  ) {
    this.clientId = this.config.get('ZOOM_OAUTH_CLIENT_ID', { infer: true }).trim();
    this.clientSecret = this.config.get('ZOOM_OAUTH_CLIENT_SECRET', { infer: true }).trim();
    this.key = parseKey(this.config.get('SETTINGS_ENCRYPTION_KEY', { infer: true }));
    if (this.clientId && !this.configured) {
      this.logger.warn('Zoom needs ZOOM_OAUTH_CLIENT_SECRET and SETTINGS_ENCRYPTION_KEY too; connecting an account is not offered');
    }
  }

  /** An empty client id is the off switch; a token that cannot be sealed is never stored. */
  get configured(): boolean {
    return Boolean(this.clientId && this.clientSecret && this.key);
  }

  /**
   * Derived, so it matches the Marketplace app's registration byte for byte
   * with one fewer env var. Register `${API_PUBLIC_URL}/v1/zoom/callback`.
   */
  redirectUri(): string {
    return `${this.config.get('API_PUBLIC_URL', { infer: true }).replace(/\/+$/, '')}/v1/zoom/callback`;
  }

  /**
   * The URL to send the browser to, or null when Zoom is not configured. No
   * `scope`: Zoom reads `recording:read` and `user:read` from the app's own
   * configuration (`ZOOM_OAUTH_SCOPES` in the client), and a scope parameter
   * here would not change what the consent screen asks for.
   */
  authorizeUrl(userId: string, returnTo: string): string | null {
    if (!this.configured) return null;
    const state: ZoomOauthState = {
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
   * flow signed. GitHub, Figma and Plaud states carry a real workspace id; a
   * Zoom state carries `null`, so the shape is the discriminant and no second
   * codec is needed.
   */
  verify(raw: string): ZoomOauthState | null {
    if (!this.key) return null;
    const state = verifyState<ZoomOauthState>(raw, this.key);
    return state?.workspaceId === null ? state : null;
  }

  /**
   * Exchanges the code, identifies the account and stores the grant as the
   * caller's credential. An outcome rather than a throw: the caller is a public
   * callback whose only honest answer is a redirect. A failed identify stores
   * nothing — not a half row — and a replayed state fails at the exchange
   * because its code is spent.
   */
  async completeAuthorization(state: ZoomOauthState, code: string): Promise<'connected' | 'auth-failed'> {
    if (!this.configured) return 'auth-failed';
    const token = await exchange(this.clientId, this.clientSecret, code, this.redirectUri());
    if (!token?.access_token || !token.refresh_token) return 'auth-failed';

    const account = await me(token.access_token);
    if (!account?.id) return 'auth-failed';
    const accountLabel = labelOf(account);

    await this.prisma.$transaction(async (tx) => {
      const held = await tx.credential.findFirst({ where: { ...ZOOM_GRANT, userId: state.userId }, orderBy: { createdAt: 'asc' } });
      if (held) {
        await tx.credential.update({
          where: { id: held.id },
          // A reconnect clears any lease a dead refresh left behind: the new pair needs no guard.
          data: { accountId: account.id, accountLabel, site: null, ...this.sealed(token, held), refreshingUntil: null },
        });
      } else {
        // The id is picked before sealing: the envelope's slot names its own row (#1106).
        const id = randomUUID();
        await tx.credential.create({
          data: {
            id,
            ...ZOOM_GRANT,
            userId: state.userId,
            site: null,
            accountId: account.id,
            accountLabel,
            ...this.sealed(token, { id }),
            refreshingUntil: null,
          },
        });
      }
    });
    return 'connected';
  }

  /** What a settings card reads: whether connecting is offered, whether it is done, and when the access token lapses. Never a token. */
  async status(userId: string): Promise<NoteZoomLinkResponse> {
    const row = this.configured ? await this.own(userId) : null;
    return {
      available: this.configured,
      connected: Boolean(row),
      accountLabel: row?.accountLabel ?? null,
      expiresAt: row?.expiresAt?.toISOString() ?? null,
    };
  }

  /**
   * A usable access token for the person's Zoom grant, refreshed when about to
   * expire or when Zoom just refused `rejected`. Null = not connected, or the
   * grant lapsed (the refresh token is gone, or Zoom revoked it). This is 7.2's
   * and 7.3's only entry point; neither refreshes on its own.
   */
  async tokenFor(userId: string, rejected?: string): Promise<string | null> {
    if (!this.configured) return null;
    for (let waited = 0; waited <= LEASE_MS; waited += WAIT_STEP_MS) {
      const row = await this.own(userId);
      if (!row) return null;
      const token = decryptSecret(row.secret, this.key, slots.credential(row, 'secret'));
      if (token && token !== rejected && row.expiresAt && row.expiresAt.getTime() - RENEW_MARGIN_MS > Date.now()) return token;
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
   * Forgets the grant. Zoom's revocation endpoint is not called — Plaud's
   * `unlink` does not revoke upstream either, and a token we no longer hold
   * cannot be used by us; the grant stays listed in the person's Zoom account
   * until it is removed there or its refresh token dies.
   */
  async unlink(userId: string): Promise<void> {
    await this.prisma.credential.deleteMany({ where: { ...ZOOM_GRANT, userId } });
  }

  /**
   * The card's *test* (#1494): read the account back through the stored grant,
   * and answer a result rather than throw.
   *
   * `tokenFor` answers the stored token, or one refresh when Zoom refuses it —
   * the same single-flight path a delivery takes, so a check never refreshes
   * beside a download. A second refusal, a missing grant and an unreachable
   * Zoom are all `ok: false` with one sentence: the person's grant is what is
   * wrong, and a 5XX would say the app is.
   */
  async check(userId: string): Promise<NoteProviderCheckResponse> {
    try {
      const token = await this.tokenFor(userId);
      if (!token) return this.checkFailed();
      const account = await me(token);
      if (account) return { ok: true, accountLabel: labelOf(account), message: null };

      // Zoom refused that token: hand it back once so `tokenFor` refreshes it,
      // and read the account again with the new one. `tokenFor` answering the
      // same token would loop forever, so an unchanged answer is the refusal.
      const refreshed = await this.tokenFor(userId, token);
      if (!refreshed || refreshed === token) return this.checkFailed();
      const second = await me(refreshed);
      return second ? { ok: true, accountLabel: labelOf(second), message: null } : this.checkFailed();
    } catch {
      // An outage, a timeout, a malformed answer: the same result. The check's
      // whole promise is that it answers, so nothing below it may escape.
      return this.checkFailed();
    }
  }

  // --- internals

  /** The one refusal shape: no account, no id, one sentence naming the provider. */
  private checkFailed(): NoteProviderCheckResponse {
    return { ok: false, accountLabel: null, message: t('error.note.providerCheckFailed', { provider: 'Zoom' }) };
  }

  private own(userId: string): Promise<Credential | null> {
    return this.prisma.credential.findFirst({ where: { ...ZOOM_GRANT, userId }, orderBy: { createdAt: 'asc' } });
  }

  /** Holds the lease; releases it on failure so the next caller can try. */
  private async refresh(row: Credential): Promise<string | null> {
    const refreshToken = decryptSecret(row.refreshSecret, this.key, slots.credential(row, 'refresh_secret'));
    const body = refreshToken ? await refresh(this.clientId, this.clientSecret, refreshToken) : null;
    if (!body?.access_token) {
      await this.prisma.credential.updateMany({ where: { id: row.id }, data: { refreshingUntil: null } });
      return null;
    }
    await this.prisma.credential.update({ where: { id: row.id }, data: { ...this.sealed(body, row), refreshingUntil: null } });
    return body.access_token;
  }

  /**
   * Both tokens and the access token's expiry. Zoom rotates the refresh token
   * on every refresh but an answer that omits it keeps the one it had — the
   * pair is only ever replaced whole.
   */
  private sealed(token: ZoomTokenResponse, row: { id: string } & Partial<Pick<Credential, 'refreshSecret'>>) {
    return {
      secret: encryptSecret(token.access_token!, this.key, slots.credential(row, 'secret')),
      expiresAt: new Date(Date.now() + (token.expires_in ?? DEFAULT_EXPIRES_IN_SECONDS) * 1000),
      refreshSecret: token.refresh_token
        ? encryptSecret(token.refresh_token, this.key, slots.credential(row, 'refresh_secret'))
        : (row.refreshSecret ?? null),
    };
  }
}

/**
 * Only a missing refresh token is lapsed. Zoom's refresh token is opaque and
 * long-lived — it carries no readable expiry — so unlike Plaud there is no
 * date to compare, and inventing one would make a working grant read as dead.
 */
function lapsed(row: Pick<Credential, 'refreshSecret'>): boolean {
  return !row.refreshSecret;
}

/**
 * Zoom's own name for the account: the email, else the first and last name,
 * else null. One rule for the row a connect stores and the label a check
 * answers, so the card never reads two different names for one account.
 */
function labelOf(account: Pick<ZoomUser, 'email' | 'first_name' | 'last_name'>): string | null {
  return blankToNull((account.email || [account.first_name, account.last_name].filter(Boolean).join(' ')));
}

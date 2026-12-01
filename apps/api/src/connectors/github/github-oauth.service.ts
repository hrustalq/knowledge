import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { decryptSecret, encryptSecret, parseKey } from '../../ai/secret-box.js';
import { slots } from '../../ai/secret-slots.js';
import { safeFetch } from '../../common/safe-fetch.js';
import type { Env } from '../../config/env.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { signState, verifyWorkspaceState, type OauthState } from './github-jwt.js';

/**
 * The user half of the GitHub integration (docs/features/30).
 *
 * This exists for exactly one reason: the account switcher must show only the
 * installations *this person* can reach. No App-level credential can answer
 * that — `GET /app/installations` lists every account the App is installed on,
 * including other people's orgs — so listing accounts honestly requires acting
 * as the user. `GET /user/installations` does, and needs a user token.
 *
 * It is not what a sync authenticates as. See `GithubAppService`.
 *
 * Tokens are stored through the same `secret-box` the connector credential
 * uses, and are keyed by our user id rather than by workspace: a GitHub
 * identity belongs to a person, and one person browsing two workspaces is still
 * one identity.
 */

/** Refresh this far ahead of expiry so a long request cannot outlive its token. */
const RENEW_MARGIN_MS = 120_000;

/** A state parameter is a round trip through a browser, not a session. Ten minutes is generous. */
const STATE_TTL_SECONDS = 600;

/** Who a person browses the App as (#857): never bound to a workspace connection. */
const GITHUB_SIGN_IN = { provider: 'github', method: 'oauth' } as const;

export interface GithubIdentity {
  githubLogin: string;
  githubAvatarUrl: string | null;
}

/**
 * What the GitHub OAuth round trip carries. The shared codec admits `null`
 * because a notes flow has no workspace (#1490); every GitHub flow has one, so
 * this narrows it back and nothing GitHub signs or verifies changes meaning.
 */
export interface GithubOauthState extends OauthState {
  workspaceId: string;
}

@Injectable()
export class GithubOauthService {
  private readonly logger = new Logger(GithubOauthService.name);
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly key: Buffer | null;

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
  ) {
    this.clientId = this.config.get('GITHUB_APP_CLIENT_ID', { infer: true }).trim();
    this.clientSecret = this.config.get('GITHUB_APP_CLIENT_SECRET', { infer: true }).trim();
    this.key = parseKey(this.config.get('SETTINGS_ENCRYPTION_KEY', { infer: true }));

    if ((this.clientId || this.clientSecret) && !this.configured) {
      // The OAuth twin of GithubAppService's warning: half a client means no
      // Connect GitHub button, and the picker falls back to the PAT fields.
      this.logger.warn(`GitHub OAuth is half-configured, missing: ${this.missing.join(', ')}`);
    }
  }

  /**
   * Both halves are required, and the encryption key is one of them: a user
   * token that cannot be encrypted must not be stored in the clear, so the
   * OAuth leg is simply not offered without it.
   */
  get configured(): boolean {
    return Boolean(this.clientId && this.clientSecret && this.key);
  }

  /** The OAuth-half keys still unset or unreadable, for the picker's admin hint (#552). */
  get missing(): string[] {
    return [
      !this.clientId && 'GITHUB_APP_CLIENT_ID',
      !this.clientSecret && 'GITHUB_APP_CLIENT_SECRET',
      !this.key && 'SETTINGS_ENCRYPTION_KEY',
    ].filter((key): key is string => Boolean(key));
  }

  // --- the state parameter ---

  /**
   * Signs the state for a redirect. The key is the settings encryption key
   * rather than a dedicated one: it is already required for this feature, and a
   * second secret to configure would be a second secret to forget.
   */
  sign(workspaceId: string, userId: string, returnTo: string): string | null {
    if (!this.key) return null;
    return signState<GithubOauthState>(
      { workspaceId, userId, returnTo, nonce: randomUUID(), exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS },
      this.key,
    );
  }

  /** Null for a forged, malformed or expired state. The callback is public; this is the gate. */
  verify(raw: string): GithubOauthState | null {
    if (!this.key) return null;
    return verifyWorkspaceState<GithubOauthState>(raw, this.key);
  }

  // --- the authorization code flow ---

  /**
   * `selectAccount` forces GitHub's account picker (docs/features/36). Without
   * it a person who already authorised is waved straight through as whichever
   * account the browser is signed in to — which is exactly wrong for a
   * reconnect whose point may be to switch to a different one.
   */
  authorizeUrl(state: string, redirectUri: string, options: { selectAccount?: boolean } = {}): string | null {
    if (!this.configured) return null;
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: redirectUri,
      state,
      ...(options.selectAccount ? { prompt: 'select_account' } : {}),
    });
    return `https://github.com/login/oauth/authorize?${params.toString()}`;
  }

  /**
   * The OAuth redirect URI, which must match what the App registration
   * declares, byte for byte. Derived rather than configured so there is one
   * fewer env var to get wrong.
   */
  redirectUri(): string {
    const base = this.config.get('API_PUBLIC_URL', { infer: true }).replace(/\/+$/, '');
    return `${base}/v1/connectors/github/callback`;
  }

  /**
   * Exchanges the code and records the identity.
   *
   * Returns false rather than throwing: the caller is a public callback whose
   * only honest response to a bad exchange is a redirect carrying an error, not
   * a stack trace.
   */
  async completeAuthorization(code: string, userId: string, redirectUri: string): Promise<boolean> {
    if (!this.configured) return false;
    try {
      const res = await safeFetch(
        'https://github.com/login/oauth/access_token',
        {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({
            client_id: this.clientId,
            client_secret: this.clientSecret,
            code,
            redirect_uri: redirectUri,
          }),
        },
        false,
      );
      if (!res.ok) return false;

      const body = (await res.json()) as TokenResponse;
      // GitHub answers 200 with an `error` field for a bad or reused code.
      if (!body.access_token) {
        this.logger.warn(`OAuth exchange refused: ${body.error ?? 'no access_token'}`);
        return false;
      }

      const identity = await this.fetchIdentity(body.access_token);
      if (!identity) return false;

      await this.store(userId, body, identity);
      return true;
    } catch (err) {
      this.logger.warn(`OAuth exchange errored: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * A usable access token for this person, refreshing if it is about to expire.
   *
   * Null means "not connected, or the connection has lapsed beyond repair" —
   * the picker turns that into the Connect GitHub button rather than an error.
   */
  async tokenFor(userId: string): Promise<string | null> {
    if (!this.key) return null;
    const row = await this.signIn(userId);
    if (!row) return null;

    const fresh = !row.expiresAt || row.expiresAt.getTime() - RENEW_MARGIN_MS > Date.now();
    if (fresh) return decryptSecret(row.secret, this.key, slots.credential(row, 'secret'));

    // Expired, and a refresh token is the only way back. Without one the App
    // does not have expiring tokens switched on, in which case `expiresAt` is
    // null and we never reach here.
    const refresh = decryptSecret(row.refreshSecret, this.key, slots.credential(row, 'refresh_secret'));
    if (!refresh || (row.refreshExpiresAt && row.refreshExpiresAt.getTime() < Date.now())) {
      return null;
    }
    return this.refresh(userId, refresh);
  }

  async identityFor(userId: string): Promise<GithubIdentity | null> {
    const row = await this.signIn(userId);
    return row ? { githubLogin: row.accountLabel ?? '', githubAvatarUrl: row.accountAvatarUrl } : null;
  }

  /** Forgetting the identity, for a disconnect. The installations stay: they are the workspace's. */
  async disconnect(userId: string): Promise<void> {
    await this.prisma.credential.deleteMany({ where: { userId, ...GITHUB_SIGN_IN } });
  }

  /** The person's GitHub sign-in (#857): a `credentials` row, one per person. */
  private signIn(userId: string) {
    return this.prisma.credential.findFirst({ where: { userId, ...GITHUB_SIGN_IN }, orderBy: { updatedAt: 'desc' } });
  }

  // --- internals ---

  private async refresh(userId: string, refreshToken: string): Promise<string | null> {
    try {
      const res = await safeFetch(
        'https://github.com/login/oauth/access_token',
        {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({
            client_id: this.clientId,
            client_secret: this.clientSecret,
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
          }),
        },
        false,
      );
      if (!res.ok) return null;

      const body = (await res.json()) as TokenResponse;
      if (!body.access_token) return null;

      const identity = await this.fetchIdentity(body.access_token);
      if (!identity) return null;
      await this.store(userId, body, identity);
      return body.access_token;
    } catch (err) {
      this.logger.warn(`OAuth refresh errored: ${(err as Error).message}`);
      return null;
    }
  }

  private async fetchIdentity(accessToken: string): Promise<RawUser | null> {
    const res = await safeFetch(
      `${this.config.get('GITHUB_API_URL', { infer: true }).replace(/\/+$/, '')}/user`,
      {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'knowledge-connector',
          authorization: `Bearer ${accessToken}`,
        },
      },
      false,
    );
    return res.ok ? ((await res.json()) as RawUser) : null;
  }

  private async store(userId: string, token: TokenResponse, identity: RawUser): Promise<void> {
    const now = Date.now();
    // Sealed for the row they land in (#1106), so the row is chosen first.
    const signIn = (id: string) => ({
      accountId: String(identity.id),
      accountLabel: identity.login,
      accountAvatarUrl: identity.avatar_url ?? null,
      secret: encryptSecret(token.access_token!, this.key, slots.credential({ id }, 'secret')),
      refreshSecret: token.refresh_token ? encryptSecret(token.refresh_token, this.key, slots.credential({ id }, 'refresh_secret')) : null,
      // Absent when the App does not expire user tokens, which is a valid
      // configuration — `tokenFor` reads null as "never stale".
      expiresAt: token.expires_in ? new Date(now + token.expires_in * 1000) : null,
      refreshExpiresAt: token.refresh_token_expires_in ? new Date(now + token.refresh_token_expires_in * 1000) : null,
    });
    await this.prisma.$transaction(async (tx) => {
      // One per person: signing in as another GitHub account replaces it.
      const [kept, ...stale] = await tx.credential.findMany({ where: { userId, ...GITHUB_SIGN_IN }, orderBy: { updatedAt: 'desc' } });
      if (stale.length) await tx.credential.deleteMany({ where: { id: { in: stale.map((c) => c.id) } } });
      if (kept) await tx.credential.update({ where: { id: kept.id }, data: signIn(kept.id) });
      else {
        const id = randomUUID();
        await tx.credential.create({ data: { id, userId, ...GITHUB_SIGN_IN, site: null, ...signIn(id) } });
      }
    });
  }
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  error?: string;
}

interface RawUser {
  id: number;
  login: string;
  avatar_url?: string | null;
}

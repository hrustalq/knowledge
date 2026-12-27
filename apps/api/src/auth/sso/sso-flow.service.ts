import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type IdentityProvider, type SsoAuthRequest, type User } from '@prisma/client';
import * as client from 'openid-client';
import {
  authMethodOf,
  type AuthSessionResponse,
  type IdpKind,
  type SsoDiscoverResponse,
  type SsoExchangeResponse,
  type SsoLoginError,
  type SsoProvidersResponse,
} from '@knowledge/contracts';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { RequestMeta } from '../../common/client-ip.js';
import { safeReturnTo } from '../../common/safe-return-to.js';
import { MAX_SSO_STATE_TTL_SEC, type Env } from '../../config/env.js';
import { t } from '../../i18n/t.js';
import { AuditService } from '../audit.service.js';
import { AuthFlowService } from '../auth-flow.service.js';
import type { Issued } from '../session-cookie.js';
import { passwordAllowedFor } from '../password-policy.js';
import { AuthPolicyService } from '../auth-policy.service.js';
import { OIDC_PRESETS, oidcConfigOf, presetOf } from './oidc-presets.js';
import { LOGOUT_TOKEN_MAX_AGE_SEC, OidcService, type LogoutClaims } from './oidc.service.js';
import { SsoLoginService, type SsoLoginOutcome } from './sso-login.service.js';
import { ssoEnabled } from './sso-enabled.guard.js';
import { unapprovedRegistration } from '../registration.js';
import { loginButtons, toLoginProvider } from './login-buttons.js';
import { liveIdpKinds } from './live-kinds.js';
import type { ExternalIdentity } from './oidc-claims.js';
import { SamlService, type SamlExpected } from './saml.service.js';
import { identityFromSamlProfile, samlConfigOf } from './saml-profile.js';
import { LDAP_DEFAULT_GROUPS_ATTRIBUTE, LdapService } from './ldap.service.js';
import { identityFromLdapEntry, ldapConfigOf } from './ldap-profile.js';
import { UUID_RE } from '@knowledge/contracts';
import { hashToken } from '../auth-tokens.js';
import { offeredForDomain } from './domain-proof.js';

/** The fragment code's lifetime: long enough for one page load, short enough to be useless later. */
const EXCHANGE_TTL_MS = 60_000;
/** Where a sign-in lands when it did not say, and where a bad `returnTo` collapses to. */
const DEFAULT_RETURN = '/documents';
const INVITATION_RETURN = '/auth/invitation';

// A logout binding survives removal of an identity link. Keep subjects
// distinct across providers even when the issuers use the same identifier.
function oidcSubjectHash(providerId: string, subject: string): string {
  return hashToken(`oidc-sub:${providerId}:${subject}`);
}

// A distinct namespace in the state index keeps spent or withdrawn grants
// out of the lookup. Hash the tuple so neither claim is stored in the marker.
function logoutMarker(providerId: string, sub: string | null, sid: string | null): string {
  return `logout.${hashToken(JSON.stringify([providerId, sub, sid]))}`;
}

// Only the preset, discovery issuer and audience determine which logout
// tokens we trust. The live-provider lookup already checks kind and enabled.
function sameLogoutTrust(provider: IdentityProvider, current: IdentityProvider): boolean {
  const before = oidcConfigOf(provider);
  const after = oidcConfigOf(current);
  return provider.preset === current.preset && before.issuer === after.issuer && before.clientId === after.clientId;
}

/** Both claims narrow a bound row. Only legacy rows use the linked
 * account match, or sid alone when the link is gone. */
function logoutScope(providerId: string, { sid, sub }: LogoutClaims, linkedUserId?: string) {
  const scope: { providerId: string; idpSessionId?: string } = { providerId };
  if (sid) scope.idpSessionId = sid;
  if (!sub) return scope;

  const subjects: { idpSubjectHash: string | null; userId?: string }[] = [
    { idpSubjectHash: oidcSubjectHash(providerId, sub) },
  ];
  if (linkedUserId) subjects.push({ idpSubjectHash: null, userId: linkedUserId });
  else if (sid) subjects.push({ idpSubjectHash: null });
  return { ...scope, OR: subjects };
}

// Hash the entire state, including the prefix. After cleanup the
// untrusted prefix can only select a fixed retry screen on failure. It
// carries no invitation credential, workspace or user-supplied destination.
function loginState(back: string): string {
  const state = client.randomState();
  return back === INVITATION_RETURN ? `i.${state}` : state;
}

function invitationState(state: string | null): boolean {
  return state !== null && /^i\.[A-Za-z0-9_-]{43}$/.test(state);
}

/**
 * The SSO login transaction (#75): start → IdP → callback → exchange. OIDC
 * comes back on a GET callback, SAML on a POST to the ACS; both end in the
 * same fragment code.
 *
 * Everything that must not be forged lives server-side in `sso_auth_requests`:
 * the browser carries only an opaque `state` there and back, stored as its
 * hash, spent by one guarded statement — so a replayed or forged state, an
 * expired one, or one for another provider all fail the same way.
 *
 * The session token never appears in a URL. The callback hands the browser a
 * 60 s single-use code in the fragment (which no server log or `Referer`
 * carries), and the web trades it for the token in a POST body.
 */
@Injectable()
export class SsoFlowService {
  private readonly logger = new Logger(SsoFlowService.name);
  private readonly web: string;
  private readonly stateTtlMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly oidc: OidcService,
    private readonly login: SsoLoginService,
    private readonly flow: AuthFlowService,
    private readonly audit: AuditService,
    private readonly policy: AuthPolicyService,
    private readonly saml: SamlService,
    private readonly ldap: LdapService,
  ) {
    this.web = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
    this.stateTtlMs = config.get('AUTH_SSO_STATE_TTL_SEC', { infer: true }) * 1000;
  }

  /** This public probe can also serve a member reauthenticating under SSO
   * enforcement. A workspace ID alone conveys no access, even to its name. */
  async loginProviders(workspaceId?: string, token?: string): Promise<SsoProvidersResponse> {
    // Admission can revoke an earlier claimant's session atomically. Read
    // the policy, session, registration and buttons from one snapshot.
    if (ssoEnabled(this.config) && typeof workspaceId === 'string' && UUID_RE.test(workspaceId) && token?.startsWith('ks_')) {
      return this.prisma.withTransaction(() => this.providersFor({ workspaceId, token }), { isolationLevel: 'RepeatableRead' });
    }
    return this.providersFor();
  }

  private async providersFor(member?: { workspaceId: string; token: string }): Promise<SsoProvidersResponse> {
    const passwordLogin = this.config.get('AUTH_PASSWORD_LOGIN_ENABLED', { infer: true });
    const options = await this.flow.signupOptions(passwordLogin);
    if (!ssoEnabled(this.config)) return { enabled: false, providers: [], passwordLogin, ...options };
    const scope = member && await this.memberScope(member.workspaceId, member.token, options.emailVerificationRequired);
    const providers = await loginButtons(this.prisma, this.config, scope);
    return { enabled: true, providers, passwordLogin, ...options };
  }

  private async memberScope(workspaceId: string, token: string, requireVerified: boolean) {
    const session = await this.prisma.session.findFirst({
      where: {
        tokenHash: hashToken(token),
        revokedAt: null,
        expiresAt: { gt: new Date() },
        user: {
          disabledAt: null,
          emailVerifiedAt: requireVerified ? { not: null } : undefined,
          memberships: { some: { workspaceId, workspace: { deletedAt: null } } },
        },
      },
      select: { userId: true },
    });
    if (session && !(await unapprovedRegistration(this.prisma, session.userId))) return { workspaceId };
  }

  /**
   * Email-first sign-in: which providers assert this address's domain. Decided
   * on the domain alone, so the answer is the same for an address with an
   * account and one without — discovery enumerates nobody.
   *
   * An enforced domain (#75 phase 4) also offers its own provider (or its
   * workspace's), and takes the password away unless the address is
   * break-glass or the workspace keeps the admin exception — which cannot be
   * told apart from here without saying who is an admin, so the field stays.
   */
  async discover(email: string): Promise<SsoDiscoverResponse> {
    const normalized = email.trim().toLowerCase();
    const domain = normalized.slice(normalized.lastIndexOf('@') + 1);
    const enforced = await this.policy.enforcedDomainFor(normalized);
    const rows = await this.prisma.identityProvider.findMany({
      where: {
        enabled: true,
        kind: { in: liveIdpKinds(this.config) },
        OR: [
          { allowedDomains: { has: domain } },
          ...(enforced
            ? [enforced.providerId ? { id: enforced.providerId } : { OR: [{ workspaceId: enforced.workspaceId }, { platformWide: true }] }]
            : []),
        ],
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    // #1143: a button for a domain the provider's workspace never proved is a
    // phishing aid (sign-in would refuse it anyway). The enforced domain is
    // proven by definition, so its providers stay.
    const offered = [];
    for (const r of rows) if (await offeredForDomain(this.prisma, r, domain, enforced)) offered.push(r);
    const password = passwordAllowedFor(normalized, this.config);
    const signup = password && (!enforced || this.policy.isBreakGlass(normalized));
    return {
      method: offered.length ? 'sso' : 'password',
      providers: offered.map(toLoginProvider),
      passwordAllowed: signup || (password && enforced?.allowPasswordForAdmins === true),
      ...await this.flow.signupOptions(signup),
      enforced: enforced !== null,
    };
  }

  /**
   * Open a transaction and answer where to send the browser — the IdP, or back
   * to /login on failure. `browser` is the flow cookie the controller set on
   * this browser (`mintBrowserBinding`); only its hash is stored, and the
   * exchange requires it, so a sign-in finishes only where it began (#1095).
   */
  async start(providerId: string, returnTo: string | undefined, browser: string): Promise<string> {
    const back = safeReturnTo(returnTo, DEFAULT_RETURN);
    const provider = await this.liveProvider(providerId, 'oidc');
    if (!provider) return this.loginUrl('failed', back);

    const oauth2 = OIDC_PRESETS[presetOf(provider.preset)].oauth2;
    const checks = {
      state: loginState(back),
      nonce: oauth2 ? null : client.randomNonce(),
      codeVerifier: client.randomPKCECodeVerifier(),
    };
    try {
      const url = await this.oidc.authorizationUrl(provider, checks);
      await this.prisma.ssoAuthRequest.create({
        data: {
          providerId: provider.id,
          stateHash: hashToken(checks.state),
          nonce: checks.nonce,
          codeVerifier: checks.codeVerifier,
          returnTo: back,
          browserHash: hashToken(browser),
          expiresAt: new Date(Date.now() + this.stateTtlMs),
        },
      });
      return url.href;
    } catch (e) {
      // The IdP is unreachable or its discovery document is wrong: an admin
      // reads why in the audit trail and the log; the person sees one line.
      this.logger.warn({ msg: 'sso start failed', providerId, err: (e as Error).message });
      return this.fail(provider, 'provider-error', (e as Error).message, back);
    }
  }

  /** The IdP's redirect back. Always answers a URL to redirect to, success or not. */
  async callback(providerId: string, query: URLSearchParams, meta: RequestMeta): Promise<string> {
    const state = query.get('state');
    const row = state && UUID_RE.test(providerId)
      ? await this.prisma.ssoAuthRequest.findUnique({ where: { stateHash: hashToken(state) }, include: { provider: true } })
      : null;
    const provider = row?.provider ?? null;
    const back = row?.returnTo ?? (invitationState(state) ? INVITATION_RETURN : DEFAULT_RETURN);

    if (!state || !row || row.providerId !== providerId || row.consumedAt || row.expiresAt < new Date()) {
      return this.fail(provider, 'invalid-state', !row ? 'unknown state' : row.consumedAt ? 'state replayed' : 'state expired or foreign', back, meta);
    }
    // Spent before anything else happens, by one guarded statement: a second
    // callback with the same state — a replay, a double submit — finds none.
    const spent = await this.prisma.ssoAuthRequest.updateMany({
      where: { id: row.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (spent.count === 0) return this.fail(provider, 'invalid-state', 'state replayed', back, meta);
    if (!provider || !provider.enabled || provider.kind !== 'oidc') {
      return this.fail(provider, 'failed', 'provider disabled', back, meta);
    }

    const idpError = query.get('error');
    if (idpError) {
      const detail = query.get('error_description')?.slice(0, 200);
      return this.fail(provider, 'provider-error', detail ? `${idpError}: ${detail}` : idpError, back, meta);
    }

    let claims;
    try {
      const callbackUrl = new URL(this.oidc.redirectUri(provider.id));
      callbackUrl.search = query.toString();
      claims = await this.oidc.complete(provider, callbackUrl, {
        state,
        nonce: row.nonce,
        codeVerifier: row.codeVerifier ?? '',
      });
    } catch (e) {
      return this.fail(provider, 'id-token-invalid', (e as Error).message, back, meta);
    }
    if (!claims.ok) return this.fail(provider, claims.error, claims.reason, back, meta);
    return this.signIn(provider, claims.identity, row.id, back, meta);
  }

  /** SAML, SP-initiated: record the AuthnRequest, then send the browser to the IdP with it. */
  async samlStart(providerId: string, returnTo: string | undefined, browser: string): Promise<string> {
    const back = safeReturnTo(returnTo, DEFAULT_RETURN);
    const provider = await this.liveProvider(providerId, 'saml');
    if (!provider) return this.loginUrl('failed', back);

    const relayState = loginState(back);
    try {
      const { url, requestId } = await this.saml.authorizationUrl(provider, relayState);
      await this.prisma.ssoAuthRequest.create({
        data: {
          providerId: provider.id,
          stateHash: hashToken(relayState),
          samlRequestId: requestId,
          returnTo: back,
          browserHash: hashToken(browser),
          expiresAt: new Date(Date.now() + this.stateTtlMs),
        },
      });
      return url;
    } catch (e) {
      this.logger.warn({ msg: 'saml start failed', providerId, err: (e as Error).message });
      return this.fail(provider, 'provider-error', (e as Error).message, back);
    }
  }

  /**
   * The IdP's POST to our ACS. `RelayState` names the transaction of an
   * SP-initiated sign-in, spent once like an OIDC `state`; without one, the
   * response is unsolicited and accepted only where the provider allows it.
   * Either way the assertion's ID is then spent too, so the same assertion
   * cannot come back as an unsolicited one with its `RelayState` stripped.
   */
  async samlAcs(providerId: string, body: Record<string, unknown>, meta: RequestMeta): Promise<string> {
    const samlResponse = typeof body.SAMLResponse === 'string' ? body.SAMLResponse : '';
    const relayState = typeof body.RelayState === 'string' ? body.RelayState : '';
    const provider = await this.samlProvider(providerId);
    const row = relayState
      ? await this.prisma.ssoAuthRequest.findUnique({ where: { stateHash: hashToken(relayState) } })
      : null;
    const solicited = row !== null && row.providerId === providerId && row.samlRequestId !== null;
    if (!solicited && invitationState(relayState)) {
      // A missing SP transaction must never fall through to IdP-initiated sign-in.
      return this.fail(provider, 'invalid-state', 'unknown invitation state', INVITATION_RETURN, meta);
    }
    const back = solicited ? row.returnTo : DEFAULT_RETURN;

    if (!provider || !provider.enabled) return this.fail(provider, 'failed', 'provider disabled', back, meta);
    let expected: SamlExpected | null = null;
    if (solicited) {
      if (row.consumedAt || row.expiresAt < new Date()) {
        return this.fail(provider, 'invalid-state', row.consumedAt ? 'state replayed' : 'state expired', back, meta);
      }
      const spent = await this.prisma.ssoAuthRequest.updateMany({ where: { id: row.id, consumedAt: null }, data: { consumedAt: new Date() } });
      if (spent.count === 0) return this.fail(provider, 'invalid-state', 'state replayed', back, meta);
      expected = { requestId: row.samlRequestId!, issuedAt: row.createdAt };
    } else if (!samlConfigOf(provider).allowIdpInitiated) {
      return this.fail(provider, 'invalid-state', row ? 'state foreign' : 'unsolicited response', back, meta);
    }
    if (!samlResponse) return this.fail(provider, 'provider-error', 'no SAMLResponse', back, meta);

    let assertion;
    try {
      assertion = await this.saml.validate(provider, samlResponse, expected);
    } catch (e) {
      const status = (e as Error).name === 'SamlStatusError';
      return this.fail(provider, status ? 'provider-error' : 'id-token-invalid', (e as Error).message, back, meta);
    }
    try {
      // The marker outlives every moment the assertion could still be accepted, then the sweeper purges it.
      await this.prisma.ssoAuthRequest.create({
        data: {
          providerId: provider.id,
          stateHash: hashToken(`saml-assertion:${provider.id}:${assertion.assertionId}`),
          returnTo: back,
          consumedAt: new Date(),
          expiresAt: new Date(Date.now() + this.saml.assertionLifetimeMs),
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        return this.fail(provider, 'invalid-state', 'assertion replayed', back, meta);
      }
      throw e;
    }

    const { emailAttribute, nameAttribute } = samlConfigOf(provider);
    const claims = identityFromSamlProfile(assertion.profile, { emailAttribute, nameAttribute, groupsAttribute: provider.groupsClaim });
    if (!claims.ok) return this.fail(provider, claims.error, claims.reason, back, meta);
    return this.signIn(provider, claims.identity, solicited ? row.id : null, back, meta);
  }

  /**
   * LDAP sign-in (#75 phase 7). No redirect leg: the web posts the typed
   * credentials here and gets the session back, so there is no transaction row
   * and no fragment code. Wrong username and wrong password are one answer;
   * so is a disabled account, as for a password login. Only an unreachable
   * directory and a sign-in the account may not make say more.
   */
  async ldapLogin(providerId: string, username: string, password: string, meta: RequestMeta): Promise<Issued<AuthSessionResponse>> {
    const provider = liveIdpKinds(this.config).includes('ldap') ? await this.liveProvider(providerId, 'ldap') : null;
    if (!provider) throw new NotFoundException(t('error.sso.providerNotFound'));
    const who = username.trim().slice(0, 100);

    const result = await this.ldap.authenticate(provider, username, password);
    if (!result.ok) {
      const unavailable = result.failure === 'unavailable';
      this.fail(provider, unavailable ? 'provider-error' : 'failed', `${result.failure} (${who}): ${result.detail}`, DEFAULT_RETURN, meta);
      if (unavailable) throw new ServiceUnavailableException(t('error.sso.ldapUnavailable'));
      throw new UnauthorizedException(t('error.sso.ldapInvalidCredentials'));
    }
    const claims = identityFromLdapEntry(result.entry, ldapConfigOf(provider), provider.groupsClaim ?? LDAP_DEFAULT_GROUPS_ATTRIBUTE);
    if (!claims.ok) {
      this.fail(provider, claims.error, `${claims.reason} (${who})`, DEFAULT_RETURN, meta);
      throw this.ldapRefusal(claims.error);
    }
    const outcome = await this.withIdentity(provider, claims.identity, null, (current, user) => this.issueSession(current, user, meta));
    if (!outcome.ok) {
      this.fail(provider, outcome.error, `${outcome.reason} (${who})`, DEFAULT_RETURN, meta, outcome.userId);
      if (outcome.error === 'account-disabled') throw new UnauthorizedException(t('error.sso.ldapInvalidCredentials'));
      throw this.ldapRefusal(outcome.error);
    }
    return outcome.value;
  }

  /** The person is who they said, but may not sign in here: the same categories /login?error= shows. */
  private ldapRefusal(error: SsoLoginError): ForbiddenException {
    return new ForbiddenException({ statusCode: HttpStatus.FORBIDDEN, message: t('error.sso.ldapRefused'), loginError: error });
  }

  /**
   * OIDC back-channel logout (#75 phase 7): the IdP ended a session and says
   * so server to server. A verified token revokes our sessions that IdP
   * session opened (`sid`), or every session of that person through this
   * provider (`sub` alone). Each token is spent once by its `jti`.
   *
   * Answers whether the token was accepted; a token that names no session we
   * hold is still accepted — the IdP did its part, and saying otherwise would
   * tell a caller which sessions exist.
   */
  async backchannelLogout(providerId: string, token: string, meta: RequestMeta): Promise<boolean> {
    const provider = await this.liveProvider(providerId, 'oidc');
    if (!provider || !token) return false;
    const refuse = (reason: string): false => {
      void this.audit.record({
        workspaceId: provider.workspaceId,
        actor: 'idp',
        action: 'auth.session_revoked',
        params: { via: 'backchannel', providerId: provider.id },
        ok: false,
        error: reason.slice(0, 500),
        ip: meta.ip,
      });
      return false;
    };

    let claims;
    try {
      claims = await this.oidc.logoutClaims(provider, token);
    } catch (e) {
      return refuse((e as Error).message);
    }
    // Never construct a provider-wide revoke, even if a verifier regresses.
    if (!claims.sid && !claims.sub) return refuse('neither sid nor sub');
    // The jti marker and the revoke commit together (#656): a marker that outlived a failed revoke
    // would refuse the IdP's retry as a replay, and the sessions would never end.
    try {
      const result = await this.withLiveProvider(provider, async () => {
        if (claims.jti) {
          await this.prisma.ssoAuthRequest.create({
            data: {
              providerId: provider.id,
              stateHash: hashToken(`logout-jti:${provider.id}:${claims.jti}`),
              returnTo: DEFAULT_RETURN,
              consumedAt: new Date(),
              // Past this the token is refused for its age anyway, then the sweeper purges the marker.
              expiresAt: new Date(Date.now() + (LOGOUT_TOKEN_MAX_AGE_SEC + 120) * 1000),
            },
          });
        }
        await this.markLogout(provider.id, claims);
        const identity = claims.sub
          ? await this.prisma.userIdentity.findUnique({ where: { providerId_subject: { providerId: provider.id, subject: claims.sub } } })
          : null;
        const where = logoutScope(provider.id, claims, identity?.userId);
        const { count } = await this.prisma.session.updateMany({
          where: { ...where, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        // An exchange spends the code before acquiring the provider lock.
        // Clear its owner too, so the locked recheck refuses a spent grant.
        await this.prisma.ssoAuthRequest.updateMany({
          where: { ...where, userId: { not: null } },
          data: { userId: null, exchangeCodeHash: null },
        });
        void this.audit.record({
          workspaceId: provider.workspaceId,
          actor: 'idp',
          action: 'auth.session_revoked',
          params: { via: 'backchannel', providerId: provider.id, by: claims.sid ? 'sid' : 'sub', sessionsRevoked: count },
          ok: true,
          ip: meta.ip,
          target: identity?.userId ?? null,
        });
        return { ok: true } as const;
      }, 'logout');
      if (!result.ok) return refuse(result.reason);
    } catch (e) {
      // Caught outside the boundary: a P2002 aborts the transaction, so nothing inside it may carry on.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return refuse('logout token replayed');
      throw e;
    }
    return true;
  }

  // Keep the latest logout per scope, independently of optional jti replay
  // protection. Use the database clock *after* waiting for the provider lock.
  // Cover even a state opened by a node with a longer configured lifetime.
  private async markLogout(providerId: string, { sub, sid }: LogoutClaims): Promise<void> {
    const key = logoutMarker(providerId, sub, sid);
    await this.prisma.$executeRaw`
      INSERT INTO sso_auth_requests (id, provider_id, state_hash, return_to, consumed_at, expires_at)
      VALUES (gen_random_uuid(), ${providerId}::uuid, ${key}, ${DEFAULT_RETURN},
              statement_timestamp(), statement_timestamp() + ${MAX_SSO_STATE_TTL_SEC} * interval '1 second')
      ON CONFLICT (state_hash) DO UPDATE
        SET consumed_at = EXCLUDED.consumed_at, expires_at = EXCLUDED.expires_at
    `;
  }

  // Compare at database precision. A callback can outlast both its original
  // state and the marker during userinfo or lock waits, so check expiry in
  // the same snapshot even if the sweeper has already removed either row.
  private async oidcStateAllowed(providerId: string, rowId: string, identity: ExternalIdentity): Promise<boolean> {
    const { subject, idpSessionId: sid } = identity;
    const keys = [logoutMarker(providerId, subject, null)];
    if (sid) keys.push(logoutMarker(providerId, null, sid), logoutMarker(providerId, subject, sid));
    const [state] = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT flow.id FROM sso_auth_requests flow
       WHERE flow.id = ${rowId}::uuid AND flow.provider_id = ${providerId}::uuid
         AND flow.expires_at > statement_timestamp()
         AND NOT EXISTS (
           SELECT 1 FROM sso_auth_requests marker
            WHERE marker.state_hash = ANY(${keys}::text[])
              AND marker.consumed_at >= flow.created_at
         )
    `;
    return !!state;
  }

  /** The SP metadata of a SAML provider, enabled or not — an admin needs it before switching it on. */
  async samlMetadata(providerId: string): Promise<string | null> {
    const provider = await this.samlProvider(providerId);
    return provider ? this.saml.metadata(provider) : null;
  }

  /** A SAML provider by id, enabled or not: the ACS audits a disabled one's refusals under its name. */
  private samlProvider(providerId: string): Promise<IdentityProvider | null> {
    return UUID_RE.test(providerId) ? this.prisma.identityProvider.findFirst({ where: { id: providerId, kind: 'saml' } }) : Promise.resolve(null);
  }

  /** Sign-ins share the provider lock. Logout must either see the
   * committed session or withdraw its grant before exchange can issue it. */
  private withLiveProvider<T>(
    provider: IdentityProvider,
    write: (current: IdentityProvider) => Promise<T>,
    operation: 'sign-in' | 'logout' = 'sign-in',
  ): Promise<T | { ok: false; error: 'failed'; reason: string }> {
    return this.prisma.withTransaction(async () => {
      const [locked] = operation === 'logout'
        ? await this.prisma.$queryRaw<{ id: string }[]>`SELECT id FROM identity_providers WHERE id = ${provider.id}::uuid FOR NO KEY UPDATE`
        : await this.prisma.$queryRaw<{ id: string }[]>`SELECT id FROM identity_providers WHERE id = ${provider.id}::uuid FOR SHARE`;
      const kind = provider.kind as IdpKind;
      const current = locked ? await this.liveProvider(provider.id, kind) : null;
      if (!current || !liveIdpKinds(this.config).includes(kind)) {
        return { ok: false, error: 'failed', reason: `provider disabled during ${operation}` };
      }
      const changed = operation === 'logout'
        ? !sameLogoutTrust(provider, current)
        : current.updatedAt.getTime() !== provider.updatedAt.getTime() || current.jitEnabled !== provider.jitEnabled;
      if (changed) {
        return { ok: false, error: 'failed', reason: `provider changed during ${operation}` };
      }
      return write(current);
    });
  }

  /** Resolve and write the grant under the same provider and account locks.
   * Recovery must either see and revoke the grant or win before resolution. */
  private async withIdentity<T>(
    provider: IdentityProvider,
    identity: ExternalIdentity,
    rowId: string | null,
    finish: (current: IdentityProvider, user: User) => Promise<T>,
  ): Promise<{ ok: true; value: T } | Extract<SsoLoginOutcome, { ok: false }>> {
    const provision = () => this.withLiveProvider(provider, async (current) => {
      if (current.kind === 'oidc' && (!rowId || !await this.oidcStateAllowed(current.id, rowId, identity))) {
        return { ok: false, error: 'invalid-state', reason: 'state expired or signed out' } as const;
      }
      const outcome = await this.login.resolve(current, identity);
      if (!outcome.ok) return outcome;
      return { ok: true, value: await finish(current, outcome.user) } as const;
    });
    try {
      return await provision();
    } catch (e) {
      // Racing first sign-ins can hit a unique index. PostgreSQL aborted the
      // transaction, so re-lock and recheck once before looking up the winner.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        return provision();
      }
      throw e;
    }
  }

  /**
   * Who the provider said signed in → an account, and the fragment code the
   * web trades for its session. The code goes on the transaction row, or on a
   * fresh one for an unsolicited SAML response, which has none.
   */
  private async signIn(
    provider: IdentityProvider,
    identity: ExternalIdentity,
    rowId: string | null,
    back: string,
    meta: RequestMeta,
  ): Promise<string> {
    if (identity.notes.length) {
      this.logger.warn({ msg: 'sso sign-in notes', providerId: provider.id, notes: identity.notes });
    }
    const outcome = await this.withIdentity(provider, identity, rowId, async (current, user) => {
      const code = randomBytes(32).toString('base64url');
      const exchange = {
        exchangeCodeHash: hashToken(code),
        userId: user.id,
        idpSessionId: identity.idpSessionId,
        idpSubjectHash: current.kind === 'oidc' && !OIDC_PRESETS[presetOf(current.preset)].oauth2
          ? oidcSubjectHash(current.id, identity.subject)
          : null,
        expiresAt: new Date(Date.now() + EXCHANGE_TTL_MS),
      };
      if (rowId) await this.prisma.ssoAuthRequest.update({ where: { id: rowId }, data: exchange });
      else {
        await this.prisma.ssoAuthRequest.create({
          data: {
            providerId: current.id,
            stateHash: hashToken(randomBytes(32).toString('base64url')),
            returnTo: back,
            consumedAt: new Date(),
            ...exchange,
          },
        });
      }
      return code;
    });
    if (!outcome.ok) return this.fail(provider, outcome.error, outcome.reason, back, meta, outcome.userId);
    // An exchange failure cannot recover returnTo from a spent code. Pass
    // only the retry context, never the invitation credential or destination.
    const retry = back === INVITATION_RETURN ? '&invitation=1' : '';
    return `${this.web}/auth/sso/complete#code=${encodeURIComponent(outcome.value)}${retry}`;
  }

  /**
   * Trade the fragment code for a session. Single-use: the guarded statement
   * clears the hash it matched. A refused code — unknown, expired or already
   * spent — is audited like any other failed sign-in (a replayed code is the
   * signal an admin looks for), and the 400 carries the `/login?error=`
   * category for the page to show. A spent code's hash is gone, so its row is
   * not found and the audit row names no provider.
   *
   * The browser must be the one that started the sign-in (#1095): the code
   * rides in a URL fragment for 60 s, and a forwarded
   * `/auth/sso/complete#code=…` would otherwise sign someone else's browser in
   * as the sender (login CSRF). Checked before the code is spent, so the
   * forwarded attempt burns nothing. A row no browser started — an unsolicited
   * SAML response the provider allows — has no binding to check.
   */
  async exchange(code: string, meta: RequestMeta, browser: string | undefined): Promise<Issued<SsoExchangeResponse>> {
    const hash = hashToken(code);
    const row = await this.prisma.ssoAuthRequest.findUnique({ where: { exchangeCodeHash: hash }, include: { provider: true } });
    if (!row || !row.userId) throw this.exchangeRefused(row?.provider ?? null, 'exchange code unknown or already spent', meta);
    if (!row.provider.enabled || !liveIdpKinds(this.config).includes(row.provider.kind as IdpKind)) {
      throw this.exchangeRefused(row.provider, 'provider disabled', meta, row.userId);
    }
    if (row.expiresAt < new Date()) throw this.exchangeRefused(row.provider, 'exchange code expired', meta, row.userId);
    if (row.browserHash && (!browser || hashToken(browser) !== row.browserHash)) {
      throw this.exchangeRefused(row.provider, 'exchange from a browser that did not start the sign-in', meta, row.userId);
    }
    const spent = await this.prisma.ssoAuthRequest.updateMany({
      where: { id: row.id, exchangeCodeHash: hash },
      data: { exchangeCodeHash: null },
    });
    if (spent.count === 0) throw this.exchangeRefused(row.provider, 'exchange code replayed', meta, row.userId);

    // Spend outside the session transaction so a failed issuance cannot
    // restore a code. Recovery clears the owner even on a spent row.
    const userId = row.userId;
    const issued = await this.withLiveProvider(row.provider, async (current) => {
      const user = await this.login.lockAccount(userId);
      if (!user || user.disabledAt) throw new UnauthorizedException(t('error.auth.accountDisabled'));
      const grant = await this.prisma.ssoAuthRequest.findUnique({ where: { id: row.id } });
      if (grant?.userId !== userId || grant.expiresAt <= new Date()) {
        return { ok: false, reason: 'exchange grant revoked or expired' } as const;
      }
      if (!await this.login.canExchange(user, current)) {
        return { ok: false, reason: 'registration required' } as const;
      }
      return { ok: true, session: await this.issueSession(current, user, meta, grant) } as const;
    });
    if (!issued.ok) throw this.exchangeRefused(row.provider, issued.reason, meta, userId);
    return { ...issued.session, returnTo: row.returnTo };
  }

  private issueSession(
    provider: IdentityProvider,
    user: User,
    meta: RequestMeta,
    grant?: Pick<SsoAuthRequest, 'idpSessionId' | 'idpSubjectHash'>,
  ) {
    return this.flow.issueSession(user, meta, {
      authMethod: authMethodOf(provider.kind),
      providerId: provider.id,
      idpSessionId: grant?.idpSessionId,
      idpSubjectHash: grant?.idpSubjectHash,
      ttlHours: provider.sessionTtlHours,
      workspaceId: provider.workspaceId,
      via: 'sso',
    });
  }

  private async liveProvider(providerId: string, kind: IdpKind): Promise<IdentityProvider | null> {
    if (!UUID_RE.test(providerId)) return null;
    return this.prisma.identityProvider.findFirst({ where: { id: providerId, enabled: true, kind } });
  }

  /** Audit the failure with its real reason; send the browser back to /login with only the category. */
  private fail(
    provider: IdentityProvider | null,
    error: SsoLoginError,
    reason: string,
    back: string,
    meta?: RequestMeta,
    userId?: string,
  ): string {
    this.auditFailure(provider, error, reason, meta, userId);
    return this.loginUrl(error, back);
  }

  /** The `auth.login_failed` row every refused sign-in leaves: the real reason for the admin, the category for the browser. */
  private auditFailure(
    provider: IdentityProvider | null,
    error: SsoLoginError,
    reason: string,
    meta?: RequestMeta,
    userId?: string,
  ): void {
    void this.audit.record({
      workspaceId: provider?.workspaceId ?? null,
      actor: 'anonymous',
      action: 'auth.login_failed',
      params: { method: authMethodOf(provider?.kind ?? 'oidc'), providerId: provider?.id ?? null, error },
      ok: false,
      error: reason.slice(0, 500),
      ip: meta?.ip,
      target: userId ?? null,
    });
  }

  /** A refused exchange code: audited, and a JSON 400 (the page POSTs it) carrying the login-error category. */
  private exchangeRefused(provider: IdentityProvider | null, reason: string, meta: RequestMeta, userId?: string): BadRequestException {
    this.auditFailure(provider, 'exchange-invalid', reason, meta, userId);
    return new BadRequestException({
      statusCode: HttpStatus.BAD_REQUEST,
      message: t('error.sso.exchangeInvalid'),
      loginError: 'exchange-invalid' satisfies SsoLoginError,
    });
  }

  private loginUrl(error: SsoLoginError, back: string): string {
    const params = new URLSearchParams({ error });
    if (back !== DEFAULT_RETURN) params.set('redirect', back);
    if (back === INVITATION_RETURN) params.set('reauth', 'sso');
    return `${this.web}/login?${params.toString()}`;
  }
}

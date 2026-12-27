import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import 'reflect-metadata';
import { BadRequestException, ForbiddenException, Logger, type LoggerService } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { closeBacktest, configureBacktest, createRootLogger } from '@knowledge/observability';
import { traceMiddleware } from '@knowledge/observability/express';
import { IDP_PRESETS, type IdpPreset } from '@knowledge/contracts';
import { decryptSecret, parseKey } from '../src/ai/secret-box.js';
import { slots } from '../src/ai/secret-slots.js';
import { AuthFlowService } from '../src/auth/auth-flow.service.js';
import { OIDC_PRESETS } from '../src/auth/sso/oidc-presets.js';
import { identityFromClaims } from '../src/auth/sso/oidc-claims.js';
import { SsoLoginService } from '../src/auth/sso/sso-login.service.js';
import { RoleSyncService } from '../src/auth/sso/role-sync.service.js';
import { normalizeDomain } from '../src/auth/sso/identity-providers.service.js';
import { safeReturnTo } from '../src/common/safe-return-to.js';
import { PinoNestLogger } from '../src/observability/nest-logger.js';
import { platformPolicy, noAuthPolicy } from './auth-policy-fakes.js';
import { fakeConfig, identityProvidersHarness, ssoHarness, WEB, WS, type Row } from './sso-fakes.js';

/**
 * OIDC sign-in end to end (#75 phase 2), against an in-process OpenID provider:
 * discovery, code + PKCE, a signed id_token, the single-use transaction, JIT,
 * the linking rules, and the fragment code the web trades for a session.
 * Everything but the database is real — `openid-client`, the HTTP round trips,
 * the signature checks.
 */

// ---------------------------------------------------------------- mock OP

interface Grant {
  challenge: string;
  clientId: string;
  redirectUri: string;
  claims: Record<string, unknown>;
}

/** The flow cookie the browser that started the sign-in carries (#1095). */
const BROWSER = 'browser-binding-of-the-starter';
const op = {
  server: null as Server | null,
  issuer: '',
  kid: 'k1',
  privateKey: null as unknown as CryptoKey,
  jwk: null as unknown as JWK,
  grants: new Map<string, Grant>(),
  tokenCalls: 0,
};

async function idToken(claims: Record<string, unknown>, audience: string): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: op.kid })
    .setIssuer(op.issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(op.privateKey);
}

function readBody(req: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (d) => (s += d)).on('end', () => resolve(s));
  });
}

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  op.privateKey = privateKey as CryptoKey;
  op.jwk = { ...(await exportJWK(publicKey)), kid: op.kid, alg: 'RS256', use: 'sig' };
  op.server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', op.issuer);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer: op.issuer,
        authorization_endpoint: `${op.issuer}/authorize`,
        token_endpoint: `${op.issuer}/token`,
        jwks_uri: `${op.issuer}/jwks`,
        userinfo_endpoint: `${op.issuer}/userinfo`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (url.pathname === '/jwks') return json(200, { keys: [op.jwk] });
    if (url.pathname === '/token' && req.method === 'POST') {
      op.tokenCalls++;
      const form = new URLSearchParams(await readBody(req));
      const grant = op.grants.get(form.get('code') ?? '');
      if (!grant) return json(400, { error: 'invalid_grant' });
      op.grants.delete(form.get('code') ?? '');
      const verifier = form.get('code_verifier') ?? '';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      if (challenge !== grant.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE' });
      if (form.get('redirect_uri') !== grant.redirectUri) return json(400, { error: 'invalid_grant' });
      return json(200, {
        access_token: `at_${randomUUID()}`,
        token_type: 'Bearer',
        expires_in: 300,
        id_token: await idToken(grant.claims, grant.clientId),
      });
    }
    json(404, {});
  });
  await new Promise<void>((r) => op.server!.listen(0, '127.0.0.1', () => r()));
  op.issuer = `http://127.0.0.1:${(op.server!.address() as AddressInfo).port}`;
});

afterAll(() => op.server?.close());

/** The IdP's half of the browser round trip: authorize the request the start URL describes. */
function authorize(startUrl: string, claims: Record<string, unknown>, overrides: { nonce?: string } = {}): URLSearchParams {
  const u = new URL(startUrl);
  expect(u.origin + u.pathname).toBe(`${op.issuer}/authorize`);
  expect(u.searchParams.get('code_challenge_method')).toBe('S256');
  const code = randomUUID();
  op.grants.set(code, {
    challenge: u.searchParams.get('code_challenge')!,
    clientId: u.searchParams.get('client_id')!,
    redirectUri: u.searchParams.get('redirect_uri')!,
    claims: { nonce: overrides.nonce ?? u.searchParams.get('nonce'), ...claims },
  });
  return new URLSearchParams({ code, state: u.searchParams.get('state')! });
}

// ---------------------------------------------------------------- fakes
// ---------------------------------------------------------------- fakes

const harness = (config = fakeConfig(), platform = platformPolicy()) =>
  ssoHarness(config, { config: { issuer: op.issuer, clientId: 'knowledge', scopes: [] } }, platform);

const meta = { ip: '203.0.113.9', userAgent: 'Browser/1' };
const person = (over: Row = {}) => ({ sub: 'kc-1', email: 'ada@corp.example', email_verified: true, name: 'Ada L', sid: 'idp-sess-1', ...over });

/** start → IdP → callback, as the browser would; returns where the callback sent it. */
async function signIn(h: ReturnType<typeof harness>, providerId: string, claims: Row, opts: { returnTo?: string; nonce?: string } = {}) {
  const start = await h.sso.start(providerId, opts.returnTo ?? '/documents', BROWSER);
  const back = authorize(start, claims, { nonce: opts.nonce });
  return h.sso.callback(providerId, back, meta);
}

const fragmentCode = (redirect: string): string | null => {
  const m = redirect.match(/^http:\/\/web\.test\/auth\/sso\/complete#code=(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
};

// ---------------------------------------------------------------- tests

describe('OIDC sign-in', () => {
  beforeEach(() => op.grants.clear());

  it('JIT-creates an SSO-only account, links the identity, grants the default role, and opens an oidc session on exchange', async () => {
    const h = harness();
    const p = h.provider();
    const redirect = await signIn(h, p.id, person(), { returnTo: '/documents/abc' });

    const code = fragmentCode(redirect);
    expect(code).toBeTruthy();
    // No session exists yet, and the redirect carries no token — only the fragment code.
    expect(h.sessions.create).not.toHaveBeenCalled();
    expect(redirect).not.toMatch(/ks_/);

    expect(h.db.users).toHaveLength(1);
    expect(h.db.users[0]).toMatchObject({ email: 'ada@corp.example', passwordHash: null, displayName: 'Ada L' });
    expect(h.db.identities[0]).toMatchObject({ providerId: p.id, subject: 'kc-1', userId: h.db.users[0].id });
    expect(h.db.members).toEqual([{ workspaceId: WS, userId: h.db.users[0].id, role: 'editor', trustedOperator: false, source: 'jit' }]);

    const res = await h.sso.exchange(code!, meta, BROWSER);
    expect(res.returnTo).toBe('/documents/abc');
    expect(res.me.authMethod).toBe('oidc');
    expect(res.token).toMatch(/^ks_/);
    const { idpSubjectHash } = h.db.requests[0];
    expect(idpSubjectHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify([res, redirect, h.audit.record.mock.calls])).not.toContain(idpSubjectHash);
    expect(h.sessions.create).toHaveBeenCalledWith(h.db.users[0].id, {
      authMethod: 'oidc',
      providerId: p.id,
      idpSessionId: 'idp-sess-1',
      idpSubjectHash,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    const actions = (h.audit.record.mock.calls as unknown as Row[][]).map((c) => c[0]);
    expect(actions.find((e) => e.action === 'auth.login')).toMatchObject({ workspaceId: WS, params: { method: 'oidc', via: 'sso', providerId: p.id } });
    expect(actions.find((e) => e.action === 'sso.jit_user_created')).toMatchObject({ workspaceId: WS });
  });

  it.each(['invitation-only', 'approval-required'] as const)('keeps eligible JIT sign-in separate from %s registration', async registration => {
    const platform = platformPolicy({
      registration, requireVerifiedEmail: true, workspaceCreation: 'admin-only',
      defaultMembership: { workspaceId: randomUUID(), role: 'admin' },
    });
    const h = harness(fakeConfig(), platform);
    const p = h.provider();
    expect(await h.sso.loginProviders(WS)).toMatchObject({ passwordLogin: true, signupEnabled: false, emailVerificationRequired: true });
    expect(await h.sso.discover('ada@corp.example')).toMatchObject({ passwordAllowed: true, signupEnabled: false });
    const { me } = await h.sso.exchange(fragmentCode(await signIn(h, p.id, person()))!, meta, BROWSER);
    expect(me).toMatchObject({
      emailVerified: true, emailVerificationRequired: true, canCreateWorkspace: false, isAdmin: false,
      memberships: [{ workspaceId: WS, role: 'editor', source: 'jit' }],
    });
  });

  it.each([
    ['disables the provider', { enabled: false }],
    ['revokes JIT', { jitEnabled: false }],
    ['changes the groups claim', { groupsClaim: 'roles' }],
  ] as const)('refuses sign-in if an admin %s during OIDC completion', async (_action, change) => {
    const h = harness();
    const p = h.provider();
    const complete = h.oidc.complete.bind(h.oidc);
    vi.spyOn(h.oidc, 'complete').mockImplementationOnce((...args) => {
      const pending = complete(...args);
      h.db.providers[0] = { ...p, ...change, updatedAt: new Date(p.updatedAt.getTime() + 1) };
      return pending;
    });

    expect(await signIn(h, p.id, person())).toBe(`${WEB}/login?error=failed`);
    expect(h.db.requests[0]).toMatchObject({ userId: null, exchangeCodeHash: null });
    expect(h.db.users).toHaveLength(0);
    expect(h.db.identities).toHaveLength(0);
    expect(h.db.members).toHaveLength(0);
    expect(h.sessions.create).not.toHaveBeenCalled();
  });

  it('rechecks JIT on a first-login retry even if the timestamp is unchanged', async () => {
    const h = harness();
    const p = h.provider();
    h.prisma.user.create.mockImplementationOnce(async () => {
      h.db.providers[0] = { ...p, jitEnabled: false };
      throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
    });
    expect(await signIn(h, p.id, person())).toBe(`${WEB}/login?error=failed`);
    expect(h.failures()).toMatchObject([{ error: 'provider changed during sign-in' }]);
    expect(h.db.identities).toHaveLength(0);
    expect(h.db.members).toHaveLength(0);
  });

  it('propagates a second unique conflict instead of retrying again', async () => {
    const h = harness();
    const p = h.provider();
    const conflict = new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
    h.prisma.user.create.mockRejectedValue(conflict);
    await expect(signIn(h, p.id, person())).rejects.toBe(conflict);
    expect(h.prisma.user.create).toHaveBeenCalledTimes(2);
  });

  it('refuses an exchange if the provider was disabled after the callback', async () => {
    const h = harness();
    const p = h.provider();
    const code = fragmentCode(await signIn(h, p.id, person()))!;
    p.enabled = false;
    await refusal(h.sso.exchange(code, meta, BROWSER));
    expect(h.sessions.create).not.toHaveBeenCalled();
  });

  it('refuses a provider change between spending the code and opening the session', async () => {
    const h = harness();
    const p = h.provider();
    const code = fragmentCode(await signIn(h, p.id, person()))!;
    vi.spyOn(h.prisma, 'withTransaction').mockImplementationOnce(async (fn) => {
      expect(h.db.requests[0].exchangeCodeHash).toBeNull();
      h.db.providers[0] = { ...p, sessionTtlHours: 1, updatedAt: new Date(p.updatedAt.getTime() + 1) };
      return fn();
    });

    await refusal(h.sso.exchange(code, meta, BROWSER));
    expect(h.sessions.create).not.toHaveBeenCalled();
    expect(h.failures()).toMatchObject([{ error: 'provider changed during sign-in' }]);
  });

  it('a second sign-in reuses the account and the identity link', async () => {
    const h = harness();
    const p = h.provider();
    await h.sso.exchange(fragmentCode(await signIn(h, p.id, person()))!, meta, BROWSER);
    // The address changed at the IdP; the subject is what identifies the person.
    await h.sso.exchange(fragmentCode(await signIn(h, p.id, person({ email: 'ada.l@corp.example' })))!, meta, BROWSER);
    expect(h.db.users).toHaveLength(1);
    expect(h.db.identities).toHaveLength(1);
  });

  /** The 400 a refused exchange answers with: the page reads `loginError` and goes to /login?error=. */
  const refusal = async (p: Promise<unknown>) => {
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({ statusCode: 400, loginError: 'exchange-invalid' });
  };

  it('a reused exchange code is refused, and audited as a failed sign-in', async () => {
    const h = harness();
    const p = h.provider();
    const code = fragmentCode(await signIn(h, p.id, person()))!;
    await h.sso.exchange(code, meta, BROWSER);
    expect(h.failures()).toHaveLength(0);

    await refusal(h.sso.exchange(code, meta, BROWSER));
    expect(h.failures()).toHaveLength(1);
    // The spent code's hash is cleared, so the row — and its provider — is not found.
    expect(h.failures()[0]).toMatchObject({
      workspaceId: null,
      actor: 'anonymous',
      ok: false,
      ip: meta.ip,
      params: { providerId: null, error: 'exchange-invalid' },
    });

    await refusal(h.sso.exchange('forged', meta, BROWSER));
    expect(h.failures()).toHaveLength(2);
  });

  it('an exchange in a browser that did not start the sign-in is refused, and spends nothing (#1095)', async () => {
    const h = harness();
    const p = h.provider();
    const code = fragmentCode(await signIn(h, p.id, person()))!;
    // The /auth/sso/complete#code=… link forwarded to someone else: their browser has no flow cookie, or another one.
    await refusal(h.sso.exchange(code, meta, undefined));
    await refusal(h.sso.exchange(code, meta, 'someone-elses-browser'));
    expect(h.sessions.create).not.toHaveBeenCalled();
    expect(h.failures()).toHaveLength(2);
    // The browser that started it still finishes.
    await expect(h.sso.exchange(code, meta, BROWSER)).resolves.toMatchObject({ token: expect.stringMatching(/^ks_/) });
  });

  it('stores only a hash of the flow cookie on the transaction', async () => {
    const h = harness();
    const p = h.provider();
    await h.sso.start(p.id, '/documents', BROWSER);
    expect(h.db.requests[0].browserHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(h.db.requests[0])).not.toContain(BROWSER);
  });

  it('an expired exchange code is refused, and audited under its provider', async () => {
    const h = harness();
    const p = h.provider();
    const code = fragmentCode(await signIn(h, p.id, person()))!;
    h.db.requests[0].expiresAt = new Date(Date.now() - 1);
    await refusal(h.sso.exchange(code, meta, BROWSER));
    expect(h.sessions.create).not.toHaveBeenCalled();
    expect(h.failures()).toHaveLength(1);
    expect(h.failures()[0]).toMatchObject({
      workspaceId: WS,
      actor: 'anonymous',
      ok: false,
      ip: meta.ip,
      error: 'exchange code expired',
      params: { method: 'oidc', providerId: p.id, error: 'exchange-invalid' },
      target: h.db.users[0].id,
    });
  });

  it('a replayed state fails to /login?error=invalid-state with an audit row, and redeems no second code', async () => {
    const h = harness();
    const p = h.provider();
    const start = await h.sso.start(p.id, '/documents', BROWSER);
    const back = authorize(start, person());
    expect(fragmentCode(await h.sso.callback(p.id, back, meta))).toBeTruthy();
    const calls = op.tokenCalls;

    const again = await h.sso.callback(p.id, back, meta);
    expect(again).toBe(`${WEB}/login?error=invalid-state`);
    expect(op.tokenCalls).toBe(calls);
    expect(h.failures().at(-1)).toMatchObject({ workspaceId: WS, ok: false, error: 'state replayed', params: { method: 'oidc', error: 'invalid-state' } });
  });

  it.each([
    ['forged', (q: URLSearchParams) => q.set('state', 'not-a-state')],
    ['missing', (q: URLSearchParams) => q.delete('state')],
  ])('a %s state fails to /login?error=invalid-state', async (_label, tamper) => {
    const h = harness();
    const p = h.provider();
    const back = authorize(await h.sso.start(p.id, '/documents', BROWSER), person());
    tamper(back);
    expect(await h.sso.callback(p.id, back, meta)).toBe(`${WEB}/login?error=invalid-state`);
    expect(h.failures()).toHaveLength(1);
  });

  it('an expired transaction fails, keeping where the person was going', async () => {
    const h = harness();
    const p = h.provider();
    const back = authorize(await h.sso.start(p.id, '/projects/x', BROWSER), person());
    h.db.requests[0].expiresAt = new Date(Date.now() - 1);
    expect(await h.sso.callback(p.id, back, meta)).toBe(`${WEB}/login?error=invalid-state&redirect=%2Fprojects%2Fx`);
    expect(h.failures()).toHaveLength(1);
    expect(h.failures()[0]).toMatchObject({ workspaceId: WS, ok: false, ip: meta.ip, params: { method: 'oidc', providerId: p.id, error: 'invalid-state' } });
  });

  it("a state from another provider's transaction fails", async () => {
    const h = harness();
    const a = h.provider();
    const b = h.provider({ name: 'Other' });
    const back = authorize(await h.sso.start(a.id, '/documents', BROWSER), person());
    expect(await h.sso.callback(b.id, back, meta)).toBe(`${WEB}/login?error=invalid-state`);
  });

  it('a wrong nonce in the id_token fails with id-token-invalid', async () => {
    const h = harness();
    const p = h.provider();
    const redirect = await signIn(h, p.id, person(), { nonce: 'attacker-nonce' });
    expect(redirect).toBe(`${WEB}/login?error=id-token-invalid`);
    expect(h.db.users).toHaveLength(0);
    expect(h.failures()[0]).toMatchObject({ ok: false, params: { error: 'id-token-invalid' } });
  });

  it('keeps invitation retry after the expired OIDC transaction has been swept', async () => {
    const h = harness();
    const p = h.provider();
    const query = authorize(await h.sso.start(p.id, '/auth/invitation', BROWSER), person());
    h.db.requests.length = 0;
    expect(await h.sso.callback(p.id, query, meta)).toBe(`${WEB}/login?error=invalid-state&redirect=%2Fauth%2Finvitation&reauth=sso`);
    expect(h.db.users).toHaveLength(0);
  });

  it('keeps the invitation retry on the login screen after cancellation or a failed exchange', async () => {
    const h = harness();
    const p = h.provider();
    const returnTo = '/auth/invitation';
    const start = new URL(await h.sso.start(p.id, returnTo, BROWSER));
    const cancelled = new URLSearchParams({ state: start.searchParams.get('state')!, error: 'access_denied' });
    expect(await h.sso.callback(p.id, cancelled, meta)).toBe(`${WEB}/login?error=provider-error&redirect=%2Fauth%2Finvitation&reauth=sso`);
    const redirect = new URL(await signIn(h, p.id, person(), { returnTo }));
    const hash = new URLSearchParams(redirect.hash.slice(1));
    expect(hash.get('invitation')).toBe('1');
    expect((await h.sso.exchange(hash.get('code')!, meta, BROWSER)).returnTo).toBe(returnTo);
  });

  it("an IdP error comes back as provider-error, with the IdP's words kept for the audit row only", async () => {
    const h = harness();
    const p = h.provider();
    const u = new URL(await h.sso.start(p.id, '/documents', BROWSER));
    const back = new URLSearchParams({ state: u.searchParams.get('state')!, error: 'access_denied', error_description: 'User cancelled' });
    expect(await h.sso.callback(p.id, back, meta)).toBe(`${WEB}/login?error=provider-error`);
    expect(h.failures()[0].error).toBe('access_denied: User cancelled');
  });

  it('JIT off refuses a first-time person with jit-disabled', async () => {
    const h = harness();
    const p = h.provider({ jitEnabled: false });
    expect(await signIn(h, p.id, person())).toBe(`${WEB}/login?error=jit-disabled`);
    expect(h.db.users).toHaveLength(0);
  });

  it('JIT never creates an account for an unverified address or a foreign domain', async () => {
    const h = harness();
    const p = h.provider();
    expect(await signIn(h, p.id, person({ email_verified: false }))).toBe(`${WEB}/login?error=email-not-verified`);
    expect(await signIn(h, p.id, person({ sub: 'kc-2', email: 'eve@elsewhere.example' }))).toBe(`${WEB}/login?error=domain-not-allowed`);
    expect(h.db.users).toHaveLength(0);
  });

  describe('linking to an existing account', () => {
    const existing = (h: ReturnType<typeof harness>, email = 'ada@corp.example') => {
      const user = { id: randomUUID(), email, displayName: 'Ada', passwordHash: 'scrypt$x', isAdmin: false, disabledAt: null, emailVerifiedAt: null, locale: 'en', avatarKey: null, avatarUpdatedAt: null };
      h.db.users.push(user);
      return user;
    };

    it('links a verified address on an allowed domain, and audits the link', async () => {
      const h = harness();
      const p = h.provider({ jitEnabled: false });
      const user = existing(h);
      // A confirmed address keeps its password; an unconfirmed one is claimed (#1094, account-claim.spec).
      user.emailVerifiedAt = new Date() as never;
      const res = await h.sso.exchange(fragmentCode(await signIn(h, p.id, person()))!, meta, BROWSER);
      expect(res.me.userId).toBe(user.id);
      expect(h.db.identities).toEqual([expect.objectContaining({ userId: user.id, providerId: p.id, subject: 'kc-1' })]);
      expect(h.db.users[0].passwordHash).toBe('scrypt$x');
      expect((h.audit.record.mock.calls as unknown as Row[][]).some((c) => c[0].action === 'sso.identity_linked')).toBe(true);
    });

    it('never links on an unverified address — the takeover the rule exists for', async () => {
      const h = harness();
      const p = h.provider();
      const user = existing(h);
      expect(await signIn(h, p.id, person({ email_verified: false }))).toBe(`${WEB}/login?error=email-not-verified`);
      expect(h.db.identities).toHaveLength(0);
      expect(h.failures()[0].target).toBe(user.id);
    });

    it('never links an address on a domain the provider may not assert', async () => {
      const h = harness();
      const p = h.provider();
      existing(h, 'ada@elsewhere.example');
      expect(await signIn(h, p.id, person({ email: 'ada@elsewhere.example' }))).toBe(`${WEB}/login?error=domain-not-allowed`);
      expect(h.db.identities).toHaveLength(0);
    });

    it('refuses a disabled account, and leaves an existing membership alone', async () => {
      const h = harness();
      const p = h.provider();
      const user = existing(h);
      h.db.members.push({ workspaceId: WS, userId: user.id, role: 'admin', source: 'manual' });
      await h.sso.exchange(fragmentCode(await signIn(h, p.id, person()))!, meta, BROWSER);
      expect(h.db.members).toEqual([{ workspaceId: WS, userId: user.id, role: 'admin', source: 'manual' }]);

      user.disabledAt = new Date() as never;
      expect(await signIn(h, p.id, person())).toBe(`${WEB}/login?error=account-disabled`);
    });
  });

  it('collapses a returnTo that would leave the web app', async () => {
    const h = harness();
    const p = h.provider();
    for (const evil of ['https://evil.example/x', '//evil.example', '/\\evil.example']) {
      const res = await h.sso.exchange(fragmentCode(await signIn(h, p.id, person(), { returnTo: evil }))!, meta, BROWSER);
      expect(res.returnTo).toBe('/documents');
    }
  });

  it('a disabled provider cannot start a sign-in', async () => {
    const h = harness();
    const p = h.provider({ enabled: false });
    expect(await h.sso.start(p.id, '/documents', BROWSER)).toBe(`${WEB}/login?error=failed`);
    expect(await h.sso.start('not-a-uuid', '/documents', BROWSER)).toBe(`${WEB}/login?error=failed`);
  });

  it('an unreachable issuer sends the browser back with provider-error', async () => {
    const h = harness();
    const p = h.provider({ config: { issuer: 'http://127.0.0.1:1', clientId: 'x', scopes: [] } });
    expect(await h.sso.start(p.id, '/documents', BROWSER)).toBe(`${WEB}/login?error=provider-error`);
  });

  it('uses the parsed protocol for mixed-case HTTP issuers on private deployments', async () => {
    const h = harness(fakeConfig({ AUTH_SSO_ALLOW_PRIVATE_URLS: true }));
    const p = h.provider({ config: { issuer: op.issuer.replace('http:', 'HTTP:'), clientId: 'knowledge', scopes: [] } });
    expect(await h.sso.start(p.id, '/documents', BROWSER)).toContain(op.issuer + '/authorize');
  });

  it('refuses a private issuer unless AUTH_SSO_ALLOW_PRIVATE_URLS', async () => {
    const h = harness(fakeConfig({ AUTH_SSO_ALLOW_PRIVATE_URLS: false }));
    const p = h.provider();
    expect(await h.sso.start(p.id, '/documents', BROWSER)).toBe(`${WEB}/login?error=provider-error`);
    expect(h.db.requests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- logs (#297)

describe('logs during an OIDC sign-in (#297)', () => {
  const nest = Logger as unknown as { staticInstanceRef: LoggerService };
  let previous: LoggerService;
  let lines: string[];
  let dir: string;

  beforeEach(() => {
    // The production wiring: pino root logger at the lowest level, behind the
    // Nest bridge, so every `new Logger(X.name)` in the flow lands in `lines`.
    lines = [];
    previous = nest.staticInstanceRef;
    const root = createRootLogger({ service: 'api', level: 'trace', stream: { write: (s: string) => void lines.push(s) } });
    Logger.overrideLogger(new PinoNestLogger(root));
    dir = mkdtempSync(join(tmpdir(), 'kn-sso-logs-'));
    configureBacktest({ enabled: true, dir, service: 'api' });
  });

  afterEach(() => {
    Logger.overrideLogger(previous);
    configureBacktest({ enabled: false });
    closeBacktest();
    rmSync(dir, { recursive: true, force: true });
  });

  /** One request through the access-log middleware: the handler runs in its trace scope, then the response finishes. */
  async function request<T>(method: string, url: string, handler: () => Promise<T>): Promise<T> {
    const onFinish: (() => void)[] = [];
    const res = { statusCode: 302, setHeader: () => undefined, getHeader: () => undefined, on: (_e: 'finish', fn: () => void) => onFinish.push(fn) };
    let out!: Promise<T>;
    traceMiddleware({ method, url, headers: {} }, res, () => {
      out = handler();
    });
    const value = await out;
    onFinish.forEach((fn) => fn());
    return value;
  }

  const accessLog = () => readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join('');

  it('carry neither the IdP code, the state, the exchange code nor the ks_ token', async () => {
    const h = harness();
    const p = h.provider();
    const start = await request('GET', `/v1/auth/oidc/${p.id}/start?returnTo=%2Fdocuments`, () => h.sso.start(p.id, '/documents', BROWSER));
    const back = authorize(start, person());
    const redirect = await request('GET', `/v1/auth/oidc/${p.id}/callback?${back}`, async () => {
      // A canary in the callback's scope: proves the capture sees a Nest
      // Logger line at debug, with the request's route mixed in.
      new Logger('Canary').debug('inside the callback');
      return h.sso.callback(p.id, back, meta);
    });
    const exchangeCode = fragmentCode(redirect)!;
    const res = await request('POST', '/v1/auth/sso/exchange', () => h.sso.exchange(exchangeCode, meta, BROWSER));
    expect(res.token).toMatch(/^ks_/);

    const canary = lines.map((l) => JSON.parse(l) as Row).find((r) => r.ctx === 'Canary');
    expect(canary).toMatchObject({ level: 20, route: `/v1/auth/oidc/${p.id}/callback?code=[REDACTED]&state=[REDACTED]` });
    await vi.waitFor(() => expect(accessLog().match(/"kind":"http\.request"/g)).toHaveLength(3));

    const written = [...lines, accessLog()].join('\n');
    for (const secret of [back.get('code')!, back.get('state')!, exchangeCode, res.token]) {
      expect(written).not.toContain(secret);
    }
    expect(written).not.toMatch(/ks_/);
  });
});

describe('discovery and login buttons', () => {
  it("discover answers on the domain alone and says whether a password is still allowed", async () => {
    const h = harness(fakeConfig({ AUTH_PASSWORD_LOGIN_ENABLED: false, AUTH_BREAK_GLASS_EMAILS: 'root@corp.example' }));
    const p = h.provider();
    h.provider({ enabled: false, name: 'Off' });
    expect(await h.sso.discover('Someone@Corp.Example')).toEqual({
      method: 'sso',
      providers: [{ id: p.id, name: 'Keycloak', kind: 'oidc', preset: 'keycloak' }],
      passwordAllowed: false,
      signupEnabled: false,
      registrationRequestEnabled: false,
      emailVerificationRequired: false,
      enforced: false,
    });
    expect((await h.sso.discover('root@corp.example')).passwordAllowed).toBe(true);
    expect(await h.sso.discover('x@other.example')).toMatchObject({ method: 'password', providers: [] });
  });

  it('discover offers no provider for a domain its workspace never proved (#1143)', async () => {
    const h = harness();
    const proven = h.provider({ name: 'Proven' });
    // Another workspace lists corp.example too, but proved nothing: a phishing button.
    h.provider({ name: 'Squatted', workspaceId: randomUUID(), allowedDomains: ['corp.example'] });
    const wide = h.provider({ name: 'Wide', workspaceId: randomUUID(), platformWide: true, allowedDomains: ['corp.example'] });
    expect((await h.sso.discover('ada@corp.example')).providers.map((p) => p.id).sort()).toEqual([proven.id, wide.id].sort());
    h.provider({ name: 'Unproven', allowedDomains: ['other.example'] });
    expect(await h.sso.discover('ada@other.example')).toMatchObject({ method: 'password', providers: [] });
  });

  it('only adds workspace buttons for a live member session', async () => {
    const h = harness();
    const own = h.provider({ name: 'A' });
    const wide = h.provider({ name: 'B', workspaceId: randomUUID(), platformWide: true });
    h.provider({ name: 'C', workspaceId: randomUUID() });
    h.provider({ name: 'D', showOnLogin: false });
    const publicOptions = await h.sso.loginProviders();
    expect(publicOptions.providers.map((p) => p.id)).toEqual([wide.id]);
    expect(await h.sso.loginProviders(WS)).toEqual(publicOptions);
    expect(await h.sso.loginProviders(WS, 'kn_key')).toEqual(publicOptions);
    expect(await h.sso.loginProviders('invalid', 'ks_session')).toEqual(publicOptions);
    expect(h.prisma.session.findFirst).not.toHaveBeenCalled();
    expect(await h.sso.loginProviders(WS, 'ks_forged')).toEqual(publicOptions);
    h.prisma.session.findFirst.mockResolvedValueOnce({ id: 'session' });
    const res = await h.sso.loginProviders(WS, 'ks_session');
    expect(res.providers.map((p) => p.id).sort()).toEqual([own.id, wide.id].sort());
    expect(await h.sso.loginProviders(WS, 'ks_session')).toEqual(publicOptions);
  });
});

describe('password ceiling', () => {
  function passwordFlow(over: Record<string, unknown>) {
    const config = fakeConfig(over);
    const audit = { record: vi.fn(async () => undefined) };
    const prisma = { user: { findUnique: vi.fn(async () => null) } };
    return new AuthFlowService(prisma as never, config as never, {} as never, {} as never, audit as never, noAuthPolicy, platformPolicy());
  }

  it('AUTH_PASSWORD_LOGIN_ENABLED=false refuses login and signup, and forgot-password mints nothing', async () => {
    const flow = passwordFlow({ AUTH_PASSWORD_LOGIN_ENABLED: false });
    await expect(flow.login('a@corp.example', 'x')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(flow.signup('a@corp.example', 'A', 'long enough')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(flow.forgotPassword('a@corp.example')).resolves.toEqual({ ok: true });
  });

  it('a break-glass address still reaches the password check', async () => {
    const flow = passwordFlow({ AUTH_PASSWORD_LOGIN_ENABLED: false, AUTH_BREAK_GLASS_EMAILS: ' Root@Corp.Example ,x@y.z' });
    // Past the ceiling, an unknown address is the usual uniform 401.
    await expect(flow.login('root@corp.example', 'x')).rejects.toMatchObject({ status: 401 });
  });
});

describe('claims', () => {
  it('Entra: pins the tenant, reads xms_edov as verification, and treats a groups overage as no groups', () => {
    const issuer = 'https://login.microsoftonline.com/0b6c7a3e-0000-4000-8000-000000000001/v2.0';
    const base = { sub: 's', email: 'a@corp.example', tid: '0b6c7a3e-0000-4000-8000-000000000001' };
    expect(identityFromClaims('entra', { ...base, tid: 'other' }, { issuer, groupsClaim: 'groups' })).toMatchObject({ ok: false, error: 'id-token-invalid' });
    const r = identityFromClaims('entra', { ...base, xms_edov: true, _claim_names: { groups: 'src1' } }, { issuer, groupsClaim: 'groups' });
    expect(r).toMatchObject({ ok: true, identity: { emailVerified: true, groups: [], notes: ['groups-overage'] } });
    expect(identityFromClaims('entra', base, { issuer, groupsClaim: 'groups' })).toMatchObject({ ok: true, identity: { emailVerified: false } });
  });

  it('Google: an account outside the hosted domain is refused even with an allowed address', async () => {
    const h = harness();
    const p = h.provider({ preset: 'generic' });
    // The generic preset does not read `hd`; a google-preset provider is checked by SsoLoginService.
    expect(fragmentCode(await signIn(h, p.id, person({ hd: undefined })))).toBeTruthy();

    const login = new SsoLoginService(h.prisma as never, h.audit as never, new RoleSyncService(h.prisma as never, h.audit as never, { permissionsChanged: () => {} } as never), platformPolicy());
    const google = { ...p, id: randomUUID(), preset: 'google' };
    const id = { subject: 'g1', email: 'bob@corp.example', emailVerified: true, displayName: null, groups: [], idpSessionId: null, notes: [] };
    expect(await login.resolve(google as never, { ...id, hostedDomain: null })).toMatchObject({ ok: false, error: 'domain-not-allowed' });
    expect(await login.resolve(google as never, { ...id, hostedDomain: 'corp.example' })).toMatchObject({ ok: true, created: true });
  });

  it('groups come from the configured claim, deduplicated and bounded', () => {
    const r = identityFromClaims('keycloak', { sub: 's', groups: ['/eng', '/eng', 'x'.repeat(300), 7] }, { issuer: 'i', groupsClaim: 'groups' });
    expect(r).toMatchObject({ ok: true, identity: { groups: ['/eng'] } });
  });
});

describe('helpers', () => {
  it('safeReturnTo keeps own paths only', () => {
    expect(safeReturnTo('/a?b=1', '/x')).toBe('/a?b=1');
    for (const bad of [undefined, '', 'https://e.x', '//e.x', '/\\e.x', '/a\\..\\/e.x', '/\t/e.x', '/\n/e.x', 'a']) expect(safeReturnTo(bad, '/x')).toBe('/x');
  });

  it('normalizeDomain folds case, a leading @ and IDN to punycode; refuses what is no domain', () => {
    expect(normalizeDomain('@Corp.Example')).toBe('corp.example');
    expect(normalizeDomain('bücher.example')).toBe('xn--bcher-kva.example');
    for (const bad of ['localhost', 'a b.example', 'https://corp.example', '']) expect(normalizeDomain(bad)).toBeNull();
  });
});

// ---------------------------------------------------------------- back-channel logout (phase 7)

describe('OIDC back-channel logout', () => {
  const EVENT = { 'http://schemas.openid.net/event/backchannel-logout': {} };

  /** A logout token as the OP would post it; `over` replaces or (with undefined) removes claims. */
  async function logoutToken(over: Row = {}, opts: { key?: CryptoKey; audience?: string; iat?: number } = {}) {
    const claims: Row = { events: EVENT, sid: 'idp-sess-1', sub: 'kc-1', jti: randomUUID(), ...over };
    for (const k of Object.keys(claims)) if (claims[k] === undefined) delete claims[k];
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: op.kid })
      .setIssuer(op.issuer)
      .setAudience(opts.audience ?? 'knowledge')
      .setIssuedAt(opts.iat ?? Math.floor(Date.now() / 1000))
      .sign(opts.key ?? op.privateKey);
  }

  /** A provider, a linked person, and sessions across two IdP sessions, another person and another provider. */
  function setup() {
    const h = harness();
    const p = h.provider();
    const other = h.provider({ name: 'Other' });
    h.db.users.push({ id: 'u-ada', email: 'ada@corp.example' }, { id: 'u-bob', email: 'bob@corp.example' });
    h.db.identities.push({ id: randomUUID(), providerId: p.id, subject: 'kc-1', userId: 'u-ada' });
    const session = (id: string, over: Row) => h.db.sessions.push({ id, providerId: p.id, userId: 'u-ada', idpSessionId: null, idpSubjectHash: null, revokedAt: null, ...over });
    session('ada-1', { idpSessionId: 'idp-sess-1' });
    session('ada-2', { idpSessionId: 'idp-sess-2' });
    session('bob-1', { userId: 'u-bob', idpSessionId: 'idp-sess-9' });
    session('ada-other', { providerId: other.id, idpSessionId: 'idp-sess-1' });
    const revoked = () => h.db.sessions.filter((s) => s.revokedAt).map((s) => s.id).sort();
    return { h, p, revoked };
  }

  it.each([
    ['rename', { name: 'Renamed' }, true],
    ['JIT toggle', { jitEnabled: false }, true],
    ['issuer change', { config: { issuer: 'https://other.example', clientId: 'knowledge' } }, false],
    ['audience change', { config: { clientId: 'other' } }, false],
    ['preset change', { preset: 'yandex' }, false],
    ['disable', { enabled: false }, false],
  ] as const)('rechecks logout trust after a concurrent %s', async (_edit, change, accepted) => {
    const { h, p, revoked } = setup();
    const verify = h.oidc.logoutClaims.bind(h.oidc);
    vi.spyOn(h.oidc, 'logoutClaims').mockImplementationOnce(async (...args) => {
      const claims = await verify(...args);
      const config = 'config' in change ? { ...p.config, ...change.config } : p.config;
      h.db.providers[0] = { ...p, ...change, config, updatedAt: new Date(p.updatedAt.getTime() + 1) };
      return claims;
    });
    expect(await h.sso.backchannelLogout(p.id, await logoutToken(), meta)).toBe(accepted);
    expect(revoked()).toEqual(accepted ? ['ada-1'] : []);
    if (!accepted) expect(h.db.requests).toHaveLength(0);
  });

  it('refuses a signed-out callback without a jti before linking or claiming an account', async () => {
    const h = harness();
    const p = h.provider();
    const complete = h.oidc.complete.bind(h.oidc);
    vi.spyOn(h.oidc, 'complete').mockImplementationOnce(async (...args) => {
      const claims = await complete(...args);
      expect(await h.sso.backchannelLogout(p.id, await logoutToken({ jti: undefined }), meta)).toBe(true);
      return claims;
    });
    expect(await signIn(h, p.id, person())).toBe(`${WEB}/login?error=invalid-state`);
    expect(h.db.users).toHaveLength(0);
    expect(h.db.members).toHaveLength(0);
    expect(h.db.identities).toHaveLength(0);
    expect(h.db.requests[0]).toMatchObject({ userId: null, exchangeCodeHash: null });
    expect(JSON.stringify(h.audit.record.mock.calls)).not.toContain(h.db.requests[1].stateHash);
  });

  it('keeps simultaneous callbacks at other providers and requires a sid when logout supplies one', async () => {
    const h = harness();
    const p = h.provider();
    const other = h.provider();
    const foreign = authorize(await h.sso.start(other.id, undefined, BROWSER), person());
    const noSid = authorize(await h.sso.start(p.id, undefined, BROWSER), person({ sid: undefined }));
    expect(await h.sso.backchannelLogout(p.id, await logoutToken(), meta)).toBe(true);
    expect(fragmentCode(await h.sso.callback(other.id, foreign, meta))).toBeTruthy();
    expect(fragmentCode(await h.sso.callback(p.id, noSid, meta))).toBeTruthy();
  });

  it('a sid revokes the sessions that IdP session opened, through this provider only', async () => {
    const { h, p, revoked } = setup();
    expect(await h.sso.backchannelLogout(p.id, await logoutToken(), meta)).toBe(true);
    expect(revoked()).toEqual(['ada-1']);
    const entry = (h.audit.record.mock.calls as unknown as Row[][]).map((c) => c[0]).find((e) => e.action === 'auth.session_revoked');
    expect(entry).toMatchObject({ ok: true, target: 'u-ada', params: { via: 'backchannel', by: 'sid', sessionsRevoked: 1 } });
  });

  it('a sub alone revokes every session of that person through this provider', async () => {
    const { h, p, revoked } = setup();
    expect(await h.sso.backchannelLogout(p.id, await logoutToken({ sid: undefined }), meta)).toBe(true);
    expect(revoked()).toEqual(['ada-1', 'ada-2']);
  });

  it('a sub nobody is linked to, with no sid, ends nothing — and is still accepted', async () => {
    const { h, p, revoked } = setup();
    expect(await h.sso.backchannelLogout(p.id, await logoutToken({ sid: undefined, sub: 'stranger' }), meta)).toBe(true);
    expect(revoked()).toEqual([]);
  });

  it('requires both claims on bound sessions and grants, even when another subject links to the same account', async () => {
    const h = harness();
    const p = h.provider();
    const other = h.provider();
    for (const [provider, claims] of [
      [p, person()], [p, person({ sid: 'other-sid' })], [p, person({ sub: 'other-sub' })], [other, person()],
    ] as const) {
      await signIn(h, provider.id, claims);
    }
    const grants = [...h.db.requests];
    expect(grants).toHaveLength(4);
    expect(grants[0].idpSubjectHash).not.toEqual(grants[3].idpSubjectHash);
    for (const grant of grants) {
      expect(grant.userId).toBe(h.db.users[0].id);
      h.db.sessions.push({ ...grant, revokedAt: null });
    }
    const revoked = () => h.db.sessions.map(s => !!s.revokedAt);
    const withdrawn = () => grants.map(g => !g.exchangeCodeHash && !g.userId);
    expect(await h.sso.backchannelLogout(p.id, await logoutToken(), meta)).toBe(true);
    expect(revoked()).toEqual([true, false, false, false]);
    expect(withdrawn()).toEqual(revoked());
    h.db.identities.length = 0;
    expect(await h.sso.backchannelLogout(p.id, await logoutToken({ sid: undefined }), meta)).toBe(true);
    expect(revoked()).toEqual([true, true, false, false]);
    expect(withdrawn()).toEqual(revoked());
    expect(await h.sso.backchannelLogout(p.id, await logoutToken({ sub: undefined }), meta)).toBe(true);
    expect(revoked()).toEqual([true, true, true, false]);
    expect(withdrawn()).toEqual(revoked());
  });

  it('uses sid alone on legacy rows without a link and keeps foreign sessions', async () => {
    const { h, p, revoked } = setup();
    h.db.identities.length = 0;
    expect(await h.sso.backchannelLogout(p.id, await logoutToken(), meta)).toBe(true);
    expect(revoked()).toEqual(['ada-1']);
  });

  it('a token is spent once by its jti', async () => {
    const { h, p } = setup();
    const token = await logoutToken({ jti: 'jti-1' });
    expect(await h.sso.backchannelLogout(p.id, token, meta)).toBe(true);
    expect(await h.sso.backchannelLogout(p.id, token, meta)).toBe(false);
  });

  it.each([
    ['another audience', {}, { audience: 'someone-else' }],
    ['a nonce (an id_token replayed as a logout token)', { nonce: 'n' }, {}],
    ['no logout event', { events: undefined }, {}],
    ['a different event', { events: { 'urn:other': {} } }, {}],
    ['a malformed sid alongside sub', { sid: ' ' }, {}],
    ['a malformed sub alongside sid', { sub: 42 }, {}],
    ['neither sid nor sub', { sid: undefined, sub: undefined }, {}],
    ['an old iat', {}, { iat: Math.floor(Date.now() / 1000) - 3600 }],
  ])('refuses %s, revoking nothing', async (_label, over, opts) => {
    const { h, p, revoked } = setup();
    expect(await h.sso.backchannelLogout(p.id, await logoutToken(over, opts), meta)).toBe(false);
    expect(revoked()).toEqual([]);
    const entry = (h.audit.record.mock.calls as unknown as Row[][]).map((c) => c[0]).find((e) => e.action === 'auth.session_revoked');
    expect(entry).toMatchObject({ ok: false, params: { via: 'backchannel' } });
  });

  it('refuses a token signed by a key the provider does not publish', async () => {
    const { h, p, revoked } = setup();
    const { privateKey } = await generateKeyPair('RS256');
    expect(await h.sso.backchannelLogout(p.id, await logoutToken({}, { key: privateKey as CryptoKey }), meta)).toBe(false);
    expect(revoked()).toEqual([]);
  });

  it('answers false for an OAuth 2 preset, a disabled provider, an unknown id and an empty body', async () => {
    const { h, p } = setup();
    const yandex = h.provider({ preset: 'yandex' });
    const off = h.provider({ enabled: false });
    const token = await logoutToken();
    expect(await h.sso.backchannelLogout(yandex.id, token, meta)).toBe(false);
    expect(await h.sso.backchannelLogout(off.id, token, meta)).toBe(false);
    expect(await h.sso.backchannelLogout(randomUUID(), token, meta)).toBe(false);
    expect(await h.sso.backchannelLogout(p.id, '', meta)).toBe(false);
  });

  it('the view names the URI to register, and none for an OAuth 2 preset', () => {
    const h = harness();
    expect(h.oidc.backchannelLogoutUri({ id: 'p1', preset: 'keycloak' })).toBe('http://api.test/v1/auth/oidc/p1/backchannel-logout');
    expect(h.oidc.backchannelLogoutUri({ id: 'p1', preset: 'yandex' })).toBeNull();
  });
});

// ---------------------------------------------------------------- provider setup (#296)

describe('OIDC provider setup', () => {
  const ENC_KEY = randomBytes(32).toString('base64');
  const ISSUER = 'https://idp.example/realms/corp';
  const SECRET = 's3cret-client-value';
  const admin = { userId: 'u1', isAdmin: false } as never;
  const body = (preset: IdpPreset) => ({ kind: 'oidc' as const, name: 'Corp', preset, issuer: ISSUER, clientId: 'knowledge', clientSecret: SECRET });
  /** Every key in a JSON value, at any depth. */
  const keysOf = (v: unknown): string[] =>
    v && typeof v === 'object' ? Object.entries(v).flatMap(([k, inner]) => [k, ...keysOf(inner)]) : [];

  it.each(IDP_PRESETS)('%s: the client secret is stored encrypted and shown only as hasSecret', async (preset) => {
    const { svc, rows, audit } = identityProvidersHarness(fakeConfig({ SETTINGS_ENCRYPTION_KEY: ENC_KEY }));
    const view = await svc.create(WS, body(preset), admin);

    expect(view).toMatchObject({ kind: 'oidc', preset, hasSecret: true, config: { clientId: 'knowledge' } });
    expect(decryptSecret(rows[0].secretCipher, parseKey(ENC_KEY), slots.identityProviderSecret(rows[0]))).toBe(SECRET);
    const json = JSON.stringify(view);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain(rows[0].secretCipher);
    expect(keysOf(view).filter((k) => /secret|cipher/i.test(k))).toEqual(['hasSecret']);
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(SECRET);
    // Google and Yandex are one IdP each: their issuer is fixed, whatever the body sends.
    expect(view.config.issuer).toBe(OIDC_PRESETS[preset].issuer ?? ISSUER);
    expect(rows[0].config.issuer).toBe(OIDC_PRESETS[preset].issuer ?? ISSUER);
  });

  it('keeps the stored secret on an update that sends none, and clears it only on an empty string', async () => {
    const { svc, rows } = identityProvidersHarness(fakeConfig({ SETTINGS_ENCRYPTION_KEY: ENC_KEY }));
    const view = await svc.create(WS, body('keycloak'), admin);
    const cipher = rows[0].secretCipher;
    expect((await svc.update(WS, view.id, { name: 'Renamed', clientId: 'knowledge-2' }, admin)).hasSecret).toBe(true);
    expect(rows[0].secretCipher).toBe(cipher);
    expect((await svc.update(WS, view.id, { clientSecret: '' }, admin)).hasSecret).toBe(false);
    expect(rows[0].secretCipher).toBeNull();
  });

  it('refuses a secret without SETTINGS_ENCRYPTION_KEY, on create and on update', async () => {
    const { svc, rows } = identityProvidersHarness(fakeConfig({ SETTINGS_ENCRYPTION_KEY: '' }));
    expect((await svc.list(WS)).secretsWritable).toBe(false);
    const err = await svc.create(WS, body('keycloak'), admin).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).message).toBe('error.sso.secretKeyMissing');
    expect(rows).toHaveLength(0);

    // Intended: a public client (PKCE, no secret) needs no key, so it saves.
    const { clientSecret: _secret, ...publicClient } = body('keycloak');
    const view = await svc.create(WS, publicClient, admin);
    expect(view.hasSecret).toBe(false);
    await expect(svc.update(WS, view.id, { clientSecret: SECRET }, admin)).rejects.toThrow('error.sso.secretKeyMissing');
    expect(rows[0].secretCipher).toBeNull();
  });
});

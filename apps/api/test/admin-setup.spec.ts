import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { SESSION_COOKIE } from '@knowledge/contracts';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { AdminSetupController } from '../src/auth/admin-setup.controller.js';
import { AdminSetupService } from '../src/auth/admin-setup.service.js';
import { inspectAdminLink, issueAdminLink, unavailable } from '../src/auth/admin-setup.js';
import { preserveAdminLogin, workingAdminIds } from '../src/auth/admin-login.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { hashToken } from '../src/auth/auth-tokens.js';
import { FRESH_PLATFORM_ACCESS_POLICY } from '../src/auth/platform-access-policy.js';
import { ApiExceptionFilter } from '../src/common/api-exception.filter.js';
import { findSecret } from '../src/common/secret-scan.js';
import { PublicRateLimiter } from '../src/public/public-rate-limit.js';

const email = 'operator@example.org';
const config = (over = {}) => new ConfigService({
  AUTH_MODE: 'api-key', AUTH_SSO_ENABLED: true, WEB_BASE_URL: 'https://kb.example', ...over,
});

function fixture() {
  const user = { id: 'one', email, isAdmin: true, disabledAt: null, emailVerifiedAt: new Date(), passwordHash: 'hash', identities: [] as object[] };
  const domain = { domain: 'example.org', enforced: false, verifiedAt: new Date(), workspaceId: 'ws' };
  const settings = { allowPasswordForAdmins: false };
  const policy = { ...FRESH_PLATFORM_ACCESS_POLICY, requireVerifiedEmail: true };
  const db = {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(async () => [user]),
    onboardingRequest: { findFirst: vi.fn(async () => null) },
    platformAccessPolicy: { findUniqueOrThrow: async () => ({ revision: 1, policy }) },
    user: { findUnique: vi.fn(async () => user), findMany: vi.fn(async () => [user]) },
    ssoDomain: { findUnique: async () => domain, findMany: vi.fn() },
    workspaceSettings: { findUnique: async () => settings },
    adminSetupLink: { updateMany: vi.fn(), create: vi.fn(), findUnique: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  return { db, tx: db as never, user, domain, settings, policy };
}

describe('operator links (#2016)', () => {
  it('stores just a 15-minute hash, audits issuance and rechecks the original administrator', async () => {
    const { tx, db, user } = fixture();
    const start = Date.now();
    const url = new URL(await issueAdminLink(tx, config(), email));
    const token = new URLSearchParams(url.hash.slice(1)).get('token')!;
    const { data } = db.adminSetupLink.create.mock.calls[0][0];
    expect(data).toEqual({ tokenHash: hashToken(token), userId: user.id, email, expiresAt: expect.any(Date) });
    expect(data.expiresAt.getTime()).toBeGreaterThanOrEqual(start + 900000);
    expect(data.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 900000);
    expect(findSecret([url.href])).toBe('knowledge-admin-link');
    expect(db.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'auth.admin_link_issued', target: user.id }) });
    expect(JSON.stringify(db.auditLog.create.mock.calls)).not.toContain(token);
    db.adminSetupLink.findUnique.mockResolvedValue(data);
    user.id = 'replacement';
    expect(await inspectAdminLink(tx, config(), token)).toEqual({ state: 'invalid' });
    user.isAdmin = false;
    await expect(issueAdminLink(tx, config(), email)).rejects.toThrow();
    expect(db.adminSetupLink.updateMany).toHaveBeenCalledTimes(1);
  });

  it('refuses a disabled account, an insecure origin or a password blocked by policy', async () => {
    const { tx, db, domain, user } = fixture();
    await expect(issueAdminLink(tx, config({ WEB_BASE_URL: 'http://remote.example' }), email)).rejects.toThrow();
    await expect(issueAdminLink(tx, config({ AUTH_PASSWORD_LOGIN_ENABLED: false }), email)).rejects.toThrow();
    domain.enforced = true;
    await expect(issueAdminLink(tx, config(), email)).rejects.toThrow();
    domain.enforced = false;
    db.$queryRaw.mockResolvedValueOnce([{ ...user, disabledAt: new Date() } as never]);
    await expect(issueAdminLink(tx, config(), email)).rejects.toThrow();
    expect(db.adminSetupLink.create).not.toHaveBeenCalled();
  });

  it.each(['админ@example.org', '"first last"@example.org', 'a..b@example.org'])(
    'rejects %s when the browser or API cannot use that password login', async address => {
      const { tx, db, user } = fixture();
      user.email = address;
      await expect(issueAdminLink(tx, config(), address)).rejects.toThrow('administrator email');
      expect(db.adminSetupLink.create).not.toHaveBeenCalled();
      expect(await workingAdminIds(tx, config(), 1)).toEqual([]);
    },
  );

  it('needs no session to inspect, requires explicit confirmation and sets only an HttpOnly cookie', async () => {
    const token = 'ka_' + '1'.repeat(64);
    const preview = { state: 'ready', email, mode: 'setup', expiresAt: new Date(Date.now() + 60000).toISOString() };
    const redeem = vi.fn().mockResolvedValueOnce({ ok: true, token: 'ks_private', expiresAt: preview.expiresAt }).mockRejectedValueOnce(unavailable('used'));
    const mod = await Test.createTestingModule({
      controllers: [AdminSetupController],
      providers: [
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: TokenAuthService, useValue: {} },
        { provide: ConfigService, useValue: config() },
        { provide: PublicRateLimiter, useValue: { hit: async () => true } },
        { provide: AdminSetupService, useValue: { inspect: () => preview, redeem } },
      ],
    }).compile();
    const app = mod.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.init();
    try {
      const http = request(app.getHttpServer());
      const base = '/v1/auth/admin-setup';
      await http.post(base + '/inspect').send({ token }).expect(200, preview);
      const body = { token, password: 'a new password', confirmedEmail: email };
      await http.post(base + '/redeem').send(body).expect(403);
      const submit = () => http.post(base + '/redeem').set('X-Requested-With', 'XMLHttpRequest');
      await submit().send({ token, password: body.password }).expect(400);
      await submit().send({ ...body, password: 'short' }).expect(400);
      expect(redeem).not.toHaveBeenCalled();
      const result = await submit().send(body).expect(200, { ok: true });
      expect(result.headers['set-cookie'][0]).toContain(SESSION_COOKIE + '=ks_private');
      expect(result.headers['set-cookie'][0]).toMatch(/HttpOnly; Secure; SameSite=Lax/);
      const replay = await submit().send(body).expect(410);
      expect(replay.body.details.reason).toBe('used');
      expect(replay.headers['set-cookie']).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

describe('last console sign-in (#2016)', () => {
  it('counts only a linked live provider past an enforced domain or a password exception', async () => {
    const { tx, db, user, domain, settings } = fixture();
    const guard = (change: () => void) => preserveAdminLogin(tx, config(), async () => change());
    await expect(guard(() => { domain.enforced = true; })).rejects.toMatchObject({ status: 409 });
    expect(await workingAdminIds(tx, config({ AUTH_BREAK_GLASS_EMAILS: email }), 2)).toEqual(['one']);
    settings.allowPasswordForAdmins = true;
    await expect(guard(() => { settings.allowPasswordForAdmins = false; })).rejects.toMatchObject({ status: 409 });
    user.identities = [{ provider: { kind: 'oidc', preset: 'google', config: { clientId: 'test' } } }];
    expect(await workingAdminIds(tx, config(), 2)).toEqual(['one']);
    expect(db.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { isAdmin: true, disabledAt: null },
      select: expect.objectContaining({ identities: {
        where: { provider: { enabled: true, kind: { in: ['oidc', 'saml'] } } },
        select: { provider: { select: { id: true, workspaceId: true, kind: true, preset: true, config: true, secretCipher: true,
          showOnLogin: true, platformWide: true, allowedDomains: true } } },
      } }),
    }));
    await expect(guard(() => { user.identities = []; })).rejects.toMatchObject({ status: 409 });
  });

  it('does not count a password if LoginDto would reject the address', async () => {
    const { tx, user } = fixture();
    user.email = 'operator@localhost';
    expect(await workingAdminIds(tx, config(), 1)).toEqual([]);
    user.identities = [{ provider: { kind: 'oidc', preset: 'google', config: { clientId: 'test' } } }];
    expect(await workingAdminIds(tx, config(), 1)).toEqual(['one']);
  });

  it('rejects locally blocked OIDC issuers without discovery or DNS', async () => {
    const { tx, user } = fixture();
    user.passwordHash = '';
    const provider = { kind: 'oidc', preset: 'generic', config: { clientId: 'example', issuer: 'https://login.example.org' } };
    user.identities = [{ provider }];
    const ids = (allow = false) => workingAdminIds(tx, config({ AUTH_SSO_ALLOW_PRIVATE_URLS: allow }), 1);
    expect(await ids()).toEqual(['one']);
    for (const issuer of ['http://login.example.org', 'https://10.0.0.1', 'https://[::1]', 'https://localhost']) {
      provider.config.issuer = issuer;
      expect(await ids()).toEqual([]);
      expect(await ids(true)).toEqual(['one']);
    }
    provider.config.issuer = 'broken';
    expect(await ids(true)).toEqual([]);
    provider.preset = 'google';
    expect(await ids()).toEqual(['one']);
  });

  it('counts a linked SAML provider only when its SP key is readable in its own slot', async () => {
    const { encryptSecret } = await import('../src/ai/secret-box.js');
    const { slots } = await import('../src/ai/secret-slots.js');
    const { generateSpKeyPair } = await import('../src/auth/sso/saml-cert.js');
    const { tx, user } = fixture();
    user.passwordHash = '';
    const key = Buffer.alloc(32, 1);
    const row = { id: 'saml', workspaceId: 'ws' };
    const sp = generateSpKeyPair('Test SP');
    const secretCipher = encryptSecret(sp.privateKeyPem, key, slots.identityProviderSecret(row));
    const provider = { ...row, kind: 'saml', secretCipher };
    user.identities = [{ provider }];
    const working = (key: Buffer) => workingAdminIds(tx, config({ SETTINGS_ENCRYPTION_KEY: key.toString('base64') }), 1);
    expect(await working(Buffer.alloc(32, 2))).toEqual([]);
    expect(await working(key)).toEqual(['one']);
    provider.workspaceId = 'another';
    expect(await working(key)).toEqual([]);
  });

  it('checks LDAP transport for every link and protects the last usable directory', async () => {
    const { tx, user } = fixture();
    user.passwordHash = '';
    const directory = { url: 'ldap://directory.example.org', startTls: false };
    user.identities = [{ provider: { kind: 'ldap', platformWide: true, showOnLogin: true, config: directory } }];
    const secure = config({ AUTH_LDAP_ENABLED: true, AUTH_LDAP_ALLOW_INSECURE: false });
    expect(await workingAdminIds(tx, secure, 1)).toEqual([]);
    expect(await workingAdminIds(tx, config({ AUTH_LDAP_ENABLED: true, AUTH_LDAP_ALLOW_INSECURE: true }), 1)).toEqual(['one']);
    const second = { ...directory, startTls: true };
    user.identities.push({ provider: { kind: 'ldap', platformWide: true, showOnLogin: true, config: second } });
    expect(await workingAdminIds(tx, secure, 1)).toEqual(['one']);
    await expect(preserveAdminLogin(tx, secure, async () => { second.startTls = false; }))
      .rejects.toMatchObject({ response: { reason: 'lastAdminLogin' } });
  });

  it('requires a platform-wide button or proven discovery path to the linked LDAP directory', async () => {
    const { tx, db, user, domain } = fixture();
    const ldap = config({ AUTH_LDAP_ENABLED: true });
    const provider = {
      id: 'directory', kind: 'ldap', config: { url: 'ldaps://directory.example.org' },
      showOnLogin: true, workspaceId: 'ws', platformWide: false, allowedDomains: [] as string[],
    };
    user.passwordHash = '';
    user.identities = [{ provider }];
    const ids = () => workingAdminIds(tx, ldap, 1);
    expect(await ids()).toEqual([]);
    provider.platformWide = true;
    expect(await ids()).toEqual(['one']);
    await expect(preserveAdminLogin(tx, ldap, async () => { provider.platformWide = false; }))
      .rejects.toMatchObject({ response: { reason: 'lastAdminLogin' } });
    expect(await ids()).toEqual([]);
    provider.allowedDomains = ['example.org'];
    db.ssoDomain.findMany.mockResolvedValueOnce([]);
    expect(await ids()).toEqual([]);
    db.ssoDomain.findMany.mockResolvedValueOnce([{ domain: 'example.org' }]);
    expect(await ids()).toEqual(['one']);
    provider.allowedDomains = [];
    domain.enforced = true;
    expect(await ids()).toEqual(['one']);
    Object.assign(domain, { providerId: 'elsewhere' });
    expect(await ids()).toEqual([]);
    Object.assign(domain, { providerId: provider.id });
    expect(await ids()).toEqual(['one']);
  });

  it('blocks required verification if it would strand the only administrator', async () => {
    const { tx, user, policy } = fixture();
    Object.assign(user, { emailVerifiedAt: null });
    policy.requireVerifiedEmail = false;
    await expect(preserveAdminLogin(tx, config(), async () => { policy.requireVerifiedEmail = true; }))
      .rejects.toMatchObject({ response: { reason: 'lastAdminLogin' } });
  });
});

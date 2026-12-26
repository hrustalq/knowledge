import { createHmac, randomBytes } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The Zoom grant (#1490): the off switch, the signed state the shared codec
 * now has to admit, the code exchange, one row per person, the single-flight
 * refresh and the callback's refusals.
 *
 * Zoom is a mocked `safeFetch`; Postgres is an in-memory stand-in that applies
 * the predicates the code asks with — the owner, the provider/method pair and
 * the guarded update's compare-and-swap — so a case that passes proves the
 * query, not the fixture.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
const { safeFetch } = await import('../src/common/safe-fetch.js');
const { decryptSecret, encryptSecret } = await import('../src/ai/secret-box.js');
const { slots } = await import('../src/ai/secret-slots.js');
const { signState, verifyState } = await import('../src/connectors/github/github-jwt.js');
const { ZoomOauthService } = await import('../src/notes/zoom/zoom-oauth.service.js');
const { ZoomController } = await import('../src/notes/zoom/zoom.controller.js');
const mockFetch = vi.mocked(safeFetch);

const KEY = randomBytes(32);
const USER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Cred = Record<string, unknown> & {
  id: string;
  userId: string;
  provider: string;
  method: string;
  secret: string;
  refreshSecret: string | null;
  expiresAt: Date | null;
  refreshingUntil: Date | null;
};

interface Where {
  id?: string;
  userId?: string;
  provider?: string;
  method?: string;
  secret?: string;
  OR?: Array<{ refreshingUntil: null } | { refreshingUntil: { lt: Date } }>;
}

/** Applies the code's predicates, never "return the fixture regardless of `where`". */
function matches(row: Cred, where: Where): boolean {
  if (where.id && row.id !== where.id) return false;
  if (where.userId && row.userId !== where.userId) return false;
  if (where.provider && row.provider !== where.provider) return false;
  if (where.method && row.method !== where.method) return false;
  if (where.secret && row.secret !== where.secret) return false;
  if (where.OR) {
    const free = where.OR.some((clause) => {
      const lease = clause.refreshingUntil;
      return lease && 'lt' in lease ? !row.refreshingUntil || row.refreshingUntil < lease.lt : row.refreshingUntil === null;
    });
    if (!free) return false;
  }
  return true;
}

function setup(env: Record<string, unknown> = {}) {
  const creds: Cred[] = [];
  const credential = {
    findFirst: async ({ where }: { where: Where }) => {
      const row = creds.find((c) => matches(c, where));
      return row ? { ...row } : null;
    },
    create: async ({ data }: { data: Cred }) => {
      creds.push({ ...data });
      return creds.at(-1);
    },
    update: async ({ where, data }: { where: Where; data: Partial<Cred> }) => {
      const row = creds.find((c) => matches(c, where));
      // Prisma throws P2025 for a miss; a TypeError here would hide which call missed.
      if (!row) throw Object.assign(new Error('P2025 record not found'), { code: 'P2025' });
      return Object.assign(row, data);
    },
    updateMany: async ({ where, data }: { where: Where; data: Partial<Cred> }) => {
      const row = creds.find((c) => matches(c, where));
      if (!row) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
    deleteMany: async ({ where }: { where: Where }) => {
      const doomed = creds.filter((c) => matches(c, where));
      for (const row of doomed) creds.splice(creds.indexOf(row), 1);
      return { count: doomed.length };
    },
  };
  const prisma = { credential, $transaction: async (fn: (tx: unknown) => unknown) => fn({ credential }) };
  const values: Record<string, unknown> = {
    ZOOM_OAUTH_CLIENT_ID: 'zoom-client',
    ZOOM_OAUTH_CLIENT_SECRET: 'zoom-secret',
    SETTINGS_ENCRYPTION_KEY: KEY.toString('base64'),
    API_PUBLIC_URL: 'https://api.example.test/',
    WEB_BASE_URL: 'https://web.example.test/',
    NOTES_ENABLED: true,
    ...env,
  };
  const config = { get: (key: string) => values[key] };
  const oauth = new ZoomOauthService(config as never, prisma as never);
  return { creds, oauth, config };
}

/** Starts a flow the way the browser does, and answers the state it was handed. */
function started(oauth: InstanceType<typeof ZoomOauthService>, returnTo = '/notes') {
  const url = new URL(oauth.authorizeUrl(USER, returnTo)!);
  return { url, state: url.searchParams.get('state')!, verified: oauth.verify(url.searchParams.get('state')!)! };
}

/** One full connect: the code exchange and the identify call. */
async function link(oauth: InstanceType<typeof ZoomOauthService>) {
  const { state, verified } = started(oauth);
  mockFetch
    .mockResolvedValueOnce(json({ access_token: 'zoom-access-1', refresh_token: 'zoom-refresh-1', expires_in: 3_600 }))
    .mockResolvedValueOnce(json({ id: 'zoom-user-1', email: 'owner@example.test', first_name: 'Rec', last_name: 'Owner' }));
  return { state, outcome: await oauth.completeAuthorization(verified, 'code-1') };
}

/** The controller with its collaborators faked at the seam each case needs. */
function controller(env: Record<string, unknown> = {}) {
  const { creds, oauth, config } = setup(env);
  const notes = { assertEnabled: vi.fn(async () => undefined) };
  const tokenAuth = {
    blocksUnverified: async () => false,
    resolveSessionCookie: vi.fn(async (token: string) => {
      if (token === 'starter') return { userId: USER };
      if (token === 'colleague') return { userId: OTHER };
      throw new Error('no session');
    }),
  };
  return {
    creds,
    oauth,
    notes,
    config,
    controller: new ZoomController(oauth, notes as never, config as never, tokenAuth as never),
  };
}

const principal = { userId: USER } as never;
const redirectOf = (res: { redirect: (url: string) => void }) => vi.mocked(res.redirect).mock.calls[0]?.[0];

afterEach(() => mockFetch.mockReset());

describe('the shared state codec after #1490', () => {
  it('accepts a state whose workspace is null and refuses one that omits it', () => {
    const nullState = { workspaceId: null, userId: USER, returnTo: '/notes', nonce: 'n', exp: 9_999_999_999 };
    expect(verifyState(signState(nullState, KEY), KEY)).toMatchObject({ workspaceId: null, userId: USER });

    // What a hand-built state without the field looks like: signed correctly, still refused.
    // The control beside it uses the same hand-built signing path with the field present,
    // so the refusal below is the absent field and not a mis-built signature.
    const signedByHand = (payload: object) => {
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const mac = Buffer.from(createHmac('sha256', KEY).update(body).digest()).toString('base64url');
      return `${body}.${mac}`;
    };
    expect(verifyState(signedByHand({ workspaceId: null, userId: USER, returnTo: '/notes', nonce: 'n', exp: 9_999_999_999 }), KEY)).toMatchObject({
      workspaceId: null,
    });
    expect(verifyState(signedByHand({ userId: USER, returnTo: '/notes', nonce: 'n', exp: 9_999_999_999 }), KEY)).toBeNull();
  });
});

describe('ZoomOauthService', () => {
  it('is off without a client id, a secret or an encryption key', async () => {
    for (const env of [{ ZOOM_OAUTH_CLIENT_ID: '' }, { ZOOM_OAUTH_CLIENT_SECRET: '' }, { SETTINGS_ENCRYPTION_KEY: '' }]) {
      const { oauth } = setup(env);
      expect(oauth.configured).toBe(false);
      expect(oauth.authorizeUrl(USER, '/notes')).toBeNull();
      expect(await oauth.tokenFor(USER)).toBeNull();
      expect(await oauth.status(USER)).toEqual({ available: false, connected: false, accountLabel: null, expiresAt: null });
    }
  });

  it('sends the person to Zoom with a derived redirect URI and a state only this server can sign — and no scope', () => {
    const { oauth } = setup();
    const { url, verified } = started(oauth);
    expect(url.origin + url.pathname).toBe('https://zoom.us/oauth/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('zoom-client');
    // Trailing slashes trimmed: the registration must match byte for byte.
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.example.test/v1/zoom/callback');
    expect(verified).toMatchObject({ workspaceId: null, userId: USER, returnTo: '/notes' });
    // The Marketplace app holds the scopes; asking here would not change consent.
    expect(url.searchParams.has('scope')).toBe(false);
    expect(url.searchParams.has('code_challenge')).toBe(false);
    expect(url.searchParams.has('access_token')).toBe(false);

    const forged = signState({ workspaceId: null, userId: USER, returnTo: '/', nonce: 'n', exp: 9_999_999_999 }, randomBytes(32));
    expect(oauth.verify(forged)).toBeNull();
    expect(oauth.verify('garbage')).toBeNull();
    // A state another flow signed carries a real workspace; it is not a Zoom state.
    const foreign = signState({ workspaceId: '11111111-1111-4111-8111-111111111111', userId: USER, returnTo: '/', nonce: 'n', exp: 9_999_999_999 }, KEY);
    expect(oauth.verify(foreign)).toBeNull();
  });

  it('stores the grant sealed, as the caller’s own row, and never as a connection', async () => {
    const { oauth, creds } = setup();
    const before = Date.now();
    const { outcome } = await link(oauth);
    expect(outcome).toBe('connected');
    expect(creds).toHaveLength(1);
    expect(creds[0]).toMatchObject({
      provider: 'zoom',
      method: 'oauth',
      userId: USER,
      site: null,
      accountId: 'zoom-user-1',
      accountLabel: 'owner@example.test',
      refreshingUntil: null,
    });
    // Both secrets are envelopes, not the plaintext, and both decrypt to what Zoom sent.
    expect(creds[0].secret.startsWith('gcm2$')).toBe(true);
    expect(creds[0].refreshSecret!.startsWith('gcm2$')).toBe(true);
    expect(creds[0].secret).not.toContain('zoom-access-1');
    expect(decryptSecret(creds[0].secret, KEY, slots.credential(creds[0], 'secret'))).toBe('zoom-access-1');
    expect(decryptSecret(creds[0].refreshSecret, KEY, slots.credential(creds[0], 'refresh_secret'))).toBe('zoom-refresh-1');
    expect(creds[0].expiresAt!.getTime() - before).toBeGreaterThan(3_590_000);
    expect(creds[0].expiresAt!.getTime() - before).toBeLessThan(3_610_000);

    // The exchange is a confidential client: HTTP Basic, no verifier, no client_id in the body.
    const init = mockFetch.mock.calls[0][1]!;
    const body = new URLSearchParams(init.body as string);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('code-1');
    expect(body.get('redirect_uri')).toBe('https://api.example.test/v1/zoom/callback');
    expect(body.has('code_verifier')).toBe(false);
    // The client is named by the Basic header only; a second copy in the body is not Zoom's shape.
    expect(body.has('client_id')).toBe(false);
    expect((init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from('zoom-client:zoom-secret').toString('base64')}`);
  });

  it('replaces the row on a reconnect rather than adding a second', async () => {
    const { oauth, creds } = setup();
    await link(oauth);
    mockFetch.mockResolvedValueOnce(json({ access_token: 'zoom-access-2', refresh_token: 'zoom-refresh-2' })).mockResolvedValueOnce(json({ id: 'zoom-user-1', first_name: 'Rec', last_name: 'Owner' }));
    const { verified } = started(oauth);
    expect(await oauth.completeAuthorization(verified, 'code-2')).toBe('connected');
    expect(creds).toHaveLength(1);
    expect(decryptSecret(creds[0].secret, KEY, slots.credential(creds[0], 'secret'))).toBe('zoom-access-2');
    // Both halves were replaced: a reconnect that kept the old refresh token would fail on the next rotation.
    expect(decryptSecret(creds[0].refreshSecret, KEY, slots.credential(creds[0], 'refresh_secret'))).toBe('zoom-refresh-2');
    // No email: the label falls back to the name Zoom reported.
    expect(creds[0].accountLabel).toBe('Rec Owner');
  });

  it('fails the connect when Zoom refuses the code or the account cannot be identified, storing nothing', async () => {
    const { oauth, creds } = setup();
    const { verified } = started(oauth);
    mockFetch.mockResolvedValueOnce(json({ error: 'invalid_grant' }, 400));
    expect(await oauth.completeAuthorization(verified, 'spent')).toBe('auth-failed');
    mockFetch.mockResolvedValueOnce(json({ access_token: 'a', refresh_token: 'r' })).mockResolvedValueOnce(json({ email: 'no-id@example.test' }));
    expect(await oauth.completeAuthorization(verified, 'code')).toBe('auth-failed');
    mockFetch.mockResolvedValueOnce(json({ access_token: 'a', refresh_token: 'r' })).mockResolvedValueOnce(new Response('', { status: 401 }));
    expect(await oauth.completeAuthorization(verified, 'code')).toBe('auth-failed');
    expect(creds).toHaveLength(0);
  });

  it('answers the stored token while it is fresh and refreshes once for two concurrent callers', async () => {
    const { oauth, creds } = setup();
    await link(oauth);
    mockFetch.mockReset();

    expect(await oauth.tokenFor(USER)).toBe('zoom-access-1');
    expect(mockFetch).not.toHaveBeenCalled();

    // Two minutes left is inside the five-minute margin: with the margin removed
    // the token would be handed out as fresh and this case would go red.
    creds[0].expiresAt = new Date(Date.now() + 2 * 60_000);
    mockFetch.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return json({ access_token: 'zoom-access-2', refresh_token: 'zoom-refresh-2', expires_in: 3_600 });
    });
    expect(await Promise.all([oauth.tokenFor(USER), oauth.tokenFor(USER)])).toEqual(['zoom-access-2', 'zoom-access-2']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const body = new URLSearchParams(mockFetch.mock.calls[0][1]!.body as string);
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('zoom-refresh-1');
    // The rotated pair replaced the old one whole, and the lease is released.
    expect(decryptSecret(creds[0].refreshSecret, KEY, slots.credential(creds[0], 'refresh_secret'))).toBe('zoom-refresh-2');
    expect(creds[0].refreshingUntil).toBeNull();
  });

  it('releases the lease and answers null when a refresh is refused, and never calls Zoom for a lapsed grant', async () => {
    const { oauth, creds } = setup();
    await link(oauth);
    mockFetch.mockReset();
    creds[0].expiresAt = new Date(Date.now() - 1_000);
    mockFetch.mockResolvedValueOnce(json({ error: 'invalid_grant' }, 400));
    expect(await oauth.tokenFor(USER)).toBeNull();
    expect(creds[0].refreshingUntil).toBeNull();

    // No refresh token left: nothing to trade, so Zoom is not called at all.
    creds[0].refreshSecret = null;
    expect(await oauth.tokenFor(USER)).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('unlinks only the caller’s Zoom row and answers the status without any secret in it', async () => {
    const { oauth, creds } = setup();
    await link(oauth);
    creds.push({
      ...creds[0],
      id: 'other-zoom',
      userId: OTHER,
      secret: encryptSecret('someone-elses-token', KEY, slots.credential({ id: 'other-zoom' }, 'secret')),
    });
    creds.push({
      ...creds[0],
      id: 'plaud-row',
      userId: USER,
      provider: 'plaud',
      secret: encryptSecret('plaud-token', KEY, slots.credential({ id: 'plaud-row' }, 'secret')),
    });

    const status = await oauth.status(USER);
    expect(status).toEqual({ available: true, connected: true, accountLabel: 'owner@example.test', expiresAt: creds[0].expiresAt!.toISOString() });
    const wire = JSON.stringify(status);
    expect(wire).not.toContain('zoom-access-1');
    expect(wire).not.toContain('zoom-secret');
    expect(wire).not.toContain('gcm2$');

    await oauth.unlink(USER);
    expect(creds.map((c) => c.id).sort()).toEqual(['other-zoom', 'plaud-row']);
    // Idempotent: a second disconnect is not an error.
    await expect(oauth.unlink(USER)).resolves.toBeUndefined();
  });
});

describe('ZoomController', () => {
  it('asks the notes switch first on every session route, so a switched-off owner gets the bare 404', async () => {
    const { controller: ctrl, notes, oauth } = controller();
    notes.assertEnabled.mockRejectedValue(new NotFoundException());
    const status = vi.spyOn(oauth, 'status');
    const authorize = vi.spyOn(oauth, 'authorizeUrl');
    const unlink = vi.spyOn(oauth, 'unlink');

    await expect(ctrl.status(principal)).rejects.toBeInstanceOf(NotFoundException);
    await expect(ctrl.authorize(principal, '/notes')).rejects.toBeInstanceOf(NotFoundException);
    await expect(ctrl.unlink(principal)).rejects.toBeInstanceOf(NotFoundException);
    expect(notes.assertEnabled).toHaveBeenCalledTimes(3);
    expect(status).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect(unlink).not.toHaveBeenCalled();
  });

  it('answers the status and the authorize URL, and the URL is null when Zoom is not configured', async () => {
    const { controller: ctrl } = controller();
    expect(await ctrl.status(principal)).toMatchObject({ available: true, connected: false, accountLabel: null, expiresAt: null });
    const { url } = await ctrl.authorize(principal, '/notes');
    expect(url).toContain('https://zoom.us/oauth/authorize?');

    const off = controller({ ZOOM_OAUTH_CLIENT_ID: '' }).controller;
    expect(await off.status(principal)).toEqual({ available: false, connected: false, accountLabel: null, expiresAt: null });
    expect(await off.authorize(principal, '/notes')).toEqual({ url: null });
  });

  it('defaults a missing or off-site return path to /notes before it is signed', async () => {
    const { controller: ctrl, oauth } = controller();
    for (const [given, signed] of [
      [undefined, '/notes'],
      ['//evil.test/x', '/notes'],
      ['/notes?tab=zoom', '/notes?tab=zoom'],
    ] as const) {
      const { url } = await ctrl.authorize(principal, given as string | undefined);
      expect(oauth.verify(new URL(url!).searchParams.get('state')!)).toMatchObject({ returnTo: signed });
    }
  });

  it('deletes the grant and answers 204 — twice, without touching anyone else', async () => {
    const { controller: ctrl, oauth, creds } = controller();
    // A method call cannot prove the decorator; the metadata is what Nest reads to answer 204.
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, ZoomController.prototype.unlink)).toBe(204);
    await link(oauth);
    creds.push({ ...creds[0], id: 'other-zoom', userId: OTHER });
    await expect(ctrl.unlink(principal)).resolves.toBeUndefined();
    expect(creds.map((c) => c.id)).toEqual(['other-zoom']);
    await expect(ctrl.unlink(principal)).resolves.toBeUndefined();
  });

  it('lands the browser on the Zoom landing page for a success, and on error for every refusal', async () => {
    const { controller: ctrl, oauth, creds } = controller();
    const { state } = started(oauth);
    mockFetch
      .mockResolvedValueOnce(json({ access_token: 'zoom-access-1', refresh_token: 'zoom-refresh-1', expires_in: 3_600 }))
      .mockResolvedValueOnce(json({ id: 'zoom-user-1', email: 'owner@example.test' }));

    const res = { redirect: vi.fn() };
    await ctrl.callback({ headers: { cookie: 'kn_token=starter' } } as never, res as never, state, 'code-1');
    expect(redirectOf(res)).toBe('https://web.example.test/oauth/zoom?outcome=connected&returnTo=%2Fnotes');
    expect(creds).toHaveLength(1);

    // A forged state and an expired one never verify, so the landing learns nothing — not even a return path.
    // A verified state presented by another browser, or by none, echoes the signed path but stores nothing.
    for (const [raw, cookie, landing] of [
      [signState({ workspaceId: null, userId: USER, returnTo: '/notes', nonce: 'n', exp: 9_999_999_999 }, randomBytes(32)), 'kn_token=starter', 'outcome=error'],
      [signState({ workspaceId: null, userId: USER, returnTo: '/notes', nonce: 'n', exp: Math.floor(Date.now() / 1000) - 10 }, KEY), 'kn_token=starter', 'outcome=error'],
      [started(oauth).state, 'kn_token=colleague', 'outcome=error&returnTo=%2Fnotes'],
      [started(oauth).state, 'kn_token=expired', 'outcome=error&returnTo=%2Fnotes'],
    ] as const) {
      const refused = { redirect: vi.fn() };
      await ctrl.callback({ headers: { cookie } } as never, refused as never, raw, 'code-2');
      expect(redirectOf(refused)).toBe(`https://web.example.test/oauth/zoom?${landing}`);
    }
    expect(creds).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('refuses the callback entirely when the notes ceiling is off', async () => {
    const { controller: ctrl, oauth, creds } = controller({ NOTES_ENABLED: false });
    const res = { redirect: vi.fn() };
    // A valid state and a code: without the ceiling nothing is exchanged or stored.
    const { state } = started(oauth);
    await ctrl.callback({ headers: { cookie: 'kn_token=starter' } } as never, res as never, state, 'code-1');
    expect(redirectOf(res)).toBe('https://web.example.test/oauth/zoom?outcome=error');
    expect(creds).toHaveLength(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('answers a declined consent screen as auth-failed and stores nothing', async () => {
    const { controller: ctrl, oauth, creds } = controller();
    const { state } = started(oauth);
    const res = { redirect: vi.fn() };
    await ctrl.callback({ headers: { cookie: 'kn_token=starter' } } as never, res as never, state, undefined);
    expect(redirectOf(res)).toBe('https://web.example.test/oauth/zoom?outcome=auth-failed&returnTo=%2Fnotes');
    expect(creds).toHaveLength(0);
    // Declined is not "exchange without a code": nothing may reach Zoom at all.
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

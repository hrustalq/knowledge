import { createHmac, randomBytes } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The Slack grant (#1493): the off switch, the signed state, the exchange
 * Slack's way, one sealed row per person, the user token that never expires,
 * the refresh kept for an app with rotation on, and the callback's refusals.
 *
 * Slack is a mocked `safeFetch`; Postgres is an in-memory stand-in that applies
 * the predicates the code asks with — the owner, the provider/method pair and
 * the guarded update's compare-and-swap — and counts its reads, so "no lease
 * spin" is proven by one `findFirst` call rather than by a stopwatch.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
const { safeFetch } = await import('../src/common/safe-fetch.js');
const { decryptSecret, encryptSecret } = await import('../src/ai/secret-box.js');
const { slots } = await import('../src/ai/secret-slots.js');
const { signState, verifyState } = await import('../src/connectors/github/github-jwt.js');
const { SlackOauthService } = await import('../src/notes/slack/slack-oauth.service.js');
const { SlackController } = await import('../src/notes/slack/slack.controller.js');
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
  accountId?: string;
  secret?: string;
  OR?: Array<{ refreshingUntil: null } | { refreshingUntil: { lt: Date } }>;
}

/** Applies the code's predicates, never "return the fixture regardless of `where`". */
function matches(row: Cred, where: Where): boolean {
  if (where.id && row.id !== where.id) return false;
  if (where.userId && row.userId !== where.userId) return false;
  if (where.provider && row.provider !== where.provider) return false;
  if (where.method && row.method !== where.method) return false;
  if (where.accountId && row.accountId !== where.accountId) return false;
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
    findFirst: vi.fn(async ({ where }: { where: Where }) => {
      const row = creds.find((c) => matches(c, where));
      return row ? { ...row } : null;
    }),
    create: vi.fn(async ({ data }: { data: Cred }) => {
      creds.push({ ...data });
      return creds.at(-1);
    }),
    update: vi.fn(async ({ where, data }: { where: Where; data: Partial<Cred> }) => {
      const row = creds.find((c) => matches(c, where));
      // Prisma throws P2025 for a miss; a TypeError here would hide which call missed.
      if (!row) throw Object.assign(new Error('P2025 record not found'), { code: 'P2025' });
      return Object.assign(row, data);
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Where; data: Partial<Cred> }) => {
      const row = creds.find((c) => matches(c, where));
      if (!row) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    }),
    deleteMany: vi.fn(async ({ where }: { where: Where }) => {
      const doomed = creds.filter((c) => matches(c, where));
      for (const row of doomed) creds.splice(creds.indexOf(row), 1);
      return { count: doomed.length };
    }),
  };
  const prisma = { credential, $transaction: async (fn: (tx: unknown) => unknown) => fn({ credential }) };
  const values: Record<string, unknown> = {
    SLACK_CLIENT_ID: 'slack-client',
    SLACK_CLIENT_SECRET: 'slack-secret',
    SETTINGS_ENCRYPTION_KEY: KEY.toString('base64'),
    API_PUBLIC_URL: 'https://api.example.test/',
    WEB_BASE_URL: 'https://web.example.test/',
    NOTES_ENABLED: true,
    ...env,
  };
  const config = { get: (key: string) => values[key] };
  const oauth = new SlackOauthService(config as never, prisma as never);
  return { creds, oauth, config, credential };
}

/** Starts a flow the way the browser does, and answers the state it was handed. */
function started(oauth: InstanceType<typeof SlackOauthService>, returnTo = '/notes') {
  const url = new URL(oauth.authorizeUrl(USER, returnTo)!);
  return { url, state: url.searchParams.get('state')!, verified: oauth.verify(url.searchParams.get('state')!)! };
}

/** The token answer Slack gives a user-scope flow: the token under `authed_user`, no top-level one. */
/** A Slack token answer; `refresh` lands under `authed_user`, the user-token shape. */
const tokenAnswer = (token = 'slack-access-1', extra: Record<string, unknown> = {}, refresh?: string) => ({
  ok: true,
  app_id: 'A1',
  team: { id: 'T1', name: 'Acme' },
  authed_user: { id: 'U1', access_token: token, scope: 'files:read,users:read', token_type: 'user', ...(refresh ? { refresh_token: refresh } : {}) },
  ...extra,
});

const userAnswer = (user: Record<string, unknown> = {}) => ({
  ok: true,
  user: { id: 'U1', name: 'eldar', real_name: 'Eldar G.', profile: { real_name: 'Eldar G.', email: 'owner@example.test' }, ...user },
});

/** One full connect: the code exchange and the label lookup. */
async function link(oauth: InstanceType<typeof SlackOauthService>, answer = tokenAnswer(), user = userAnswer()) {
  const { state, verified } = started(oauth);
  mockFetch.mockResolvedValueOnce(json(answer)).mockResolvedValueOnce(json(user));
  return { state, outcome: await oauth.completeAuthorization(verified, 'code-1') };
}

/** The controller with its collaborators faked at the seam each case needs. */
function controller(env: Record<string, unknown> = {}) {
  const { creds, oauth, config } = setup(env);
  const notes = { assertEnabled: vi.fn(async () => undefined) };
  const tokenAuth = {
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
    controller: new SlackController(oauth, notes as never, config as never, tokenAuth as never),
  };
}

const principal = { userId: USER } as never;
const redirectOf = (res: { redirect: (url: string) => void }) => vi.mocked(res.redirect).mock.calls[0]?.[0];

afterEach(() => mockFetch.mockReset());

describe('the shared state codec for a Slack grant', () => {
  it('accepts a state whose workspace is null and refuses one that omits it', () => {
    const nullState = { workspaceId: null, userId: USER, returnTo: '/notes', nonce: 'n', exp: 9_999_999_999 };
    expect(verifyState(signState(nullState, KEY), KEY)).toMatchObject({ workspaceId: null, userId: USER });

    const signedByHand = (payload: object) => {
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const mac = Buffer.from(createHmac('sha256', KEY).update(body).digest()).toString('base64url');
      return `${body}.${mac}`;
    };
    expect(verifyState(signedByHand({ userId: USER, returnTo: '/notes', nonce: 'n', exp: 9_999_999_999 }), KEY)).toBeNull();
  });
});

describe('SlackOauthService', () => {
  it('is off without a client id, a secret or an encryption key', async () => {
    for (const env of [{ SLACK_CLIENT_ID: '' }, { SLACK_CLIENT_SECRET: '' }, { SETTINGS_ENCRYPTION_KEY: '' }]) {
      const { oauth, credential } = setup(env);
      expect(oauth.configured).toBe(false);
      expect(oauth.authorizeUrl(USER, '/notes')).toBeNull();
      expect(await oauth.tokenFor(USER)).toBeNull();
      expect(await oauth.status(USER)).toEqual({ available: false, connected: false, accountLabel: null, expiresAt: null });
      // Nothing was even read: the off switch is the constructor's answer.
      expect(credential.findFirst).not.toHaveBeenCalled();
    }
  });

  it('sends the person to Slack with a derived redirect URI, the two user scopes and a state only this server can sign', () => {
    const { oauth } = setup();
    const { url, verified } = started(oauth);
    expect(url.origin + url.pathname).toBe('https://slack.com/oauth/v2/authorize');
    expect(url.searchParams.get('client_id')).toBe('slack-client');
    // Trailing slashes trimmed: the registration must match byte for byte.
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.example.test/v1/slack/callback');
    expect(verified).toMatchObject({ workspaceId: null, userId: USER, returnTo: '/notes' });
    // User scopes travel in `user_scope`: `scope` would ask for bot scopes this app has no user for.
    expect(url.searchParams.get('user_scope')).toBe('files:read,users:read');
    expect(url.searchParams.has('scope')).toBe(false);
    // `users.identity` needs identity.basic, which this app does not request.
    expect(url.search).not.toContain('identity');
    expect(url.searchParams.has('code_challenge')).toBe(false);

    const forged = signState({ workspaceId: null, userId: USER, returnTo: '/', nonce: 'n', exp: 9_999_999_999 }, randomBytes(32));
    expect(oauth.verify(forged)).toBeNull();
    expect(oauth.verify('garbage')).toBeNull();
    // A state another flow signed carries a real workspace; it is not a Slack state.
    const foreign = signState({ workspaceId: '11111111-1111-4111-8111-111111111111', userId: USER, returnTo: '/', nonce: 'n', exp: 9_999_999_999 }, KEY);
    expect(oauth.verify(foreign)).toBeNull();
  });

  it('stores the grant sealed with the team:user identity, no expiry and no refresh token unless Slack sends one', async () => {
    const { oauth, creds } = setup();
    const before = Date.now();
    const { outcome } = await link(oauth);
    expect(outcome).toBe('connected');
    expect(creds).toHaveLength(1);
    expect(creds[0]).toMatchObject({
      provider: 'slack',
      method: 'oauth',
      userId: USER,
      site: null,
      accountId: 'T1:U1',
      accountLabel: 'Eldar G.',
      // A user token has no lifetime here, and no rotation is on: nothing to watch.
      expiresAt: null,
      refreshSecret: null,
      refreshingUntil: null,
    });
    // The secret is an envelope, not the plaintext, and it decrypts to what Slack sent.
    expect(creds[0].secret.startsWith('gcm2$')).toBe(true);
    expect(creds[0].secret).not.toContain('slack-access-1');
    expect(decryptSecret(creds[0].secret, KEY, slots.credential(creds[0], 'secret'))).toBe('slack-access-1');
    expect(Date.now() - before).toBeLessThan(5_000);

    // The exchange is Slack's form: the client's halves in the body, no Basic header.
    const init = mockFetch.mock.calls[0][1]!;
    const body = new URLSearchParams(init.body as string);
    expect(body.get('grant_type')).toBeNull();
    expect(body.get('client_id')).toBe('slack-client');
    expect(body.get('client_secret')).toBe('slack-secret');
    expect(body.get('code')).toBe('code-1');
    expect(body.get('redirect_uri')).toBe('https://api.example.test/v1/slack/callback');
    expect(body.has('code_verifier')).toBe(false);
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
    // The label is read from `users.info` with the user token, not `users.identity`.
    expect(mockFetch.mock.calls[1][0]).toBe('https://slack.com/api/users.info?user=U1');
    expect((mockFetch.mock.calls[1][1]!.headers as Record<string, string>).authorization).toBe('Bearer slack-access-1');
  });

  it('reads the token under authed_user, falls back to the top level, and stores a refresh token only when one arrives', async () => {
    // (a) Both shapes present: the user token under `authed_user` wins, which is
    // the one Slack documents for a user-scope flow, and a rotation-enabled user
    // answer carries the refresh token under `authed_user` too.
    const both = setup();
    await link(both.oauth, tokenAnswer('slack-user-token', { access_token: 'slack-bot-token' }, 'slack-refresh-1'));
    expect(decryptSecret(both.creds[0].secret, KEY, slots.credential(both.creds[0], 'secret'))).toBe('slack-user-token');
    // A rotation-enabled app's refresh token is stored sealed; the access token still has no expiry.
    expect(decryptSecret(both.creds[0].refreshSecret, KEY, slots.credential(both.creds[0], 'refresh_secret'))).toBe('slack-refresh-1');
    expect(both.creds[0].expiresAt).toBeNull();

    // (a2) The same grant also reads a top-level refresh token, which is where
    // Slack puts it on a bot-scope answer; either shape seals one.
    const topLevel = setup();
    await link(topLevel.oauth, tokenAnswer('slack-access-1', { refresh_token: 'slack-refresh-top' }));
    expect(decryptSecret(topLevel.creds[0].refreshSecret, KEY, slots.credential(topLevel.creds[0], 'refresh_secret'))).toBe('slack-refresh-top');

    // (b) A bot-scope answer carries the pair at the top level and no `authed_user` token:
    // the fallback is what keeps that grant stored with its identity intact.
    const bot = setup();
    await link(
      bot.oauth,
      { ok: true, access_token: 'slack-top-token', team: { id: 'T2' }, authed_user: { id: 'U2' } },
      userAnswer({ id: 'U2', name: 'other', real_name: 'Other P.', profile: {} }),
    );
    expect(decryptSecret(bot.creds[0].secret, KEY, slots.credential(bot.creds[0], 'secret'))).toBe('slack-top-token');
    expect(bot.creds[0]).toMatchObject({ accountId: 'T2:U2', accountLabel: 'other' });
  });

  it('labels the account from real_name, else the email, else the handle, and survives a refused label lookup', async () => {
    const byEmail = setup();
    await link(byEmail.oauth, tokenAnswer(), userAnswer({ profile: { email: 'only@example.test' } }));
    expect(byEmail.creds[0].accountLabel).toBe('only@example.test');

    const byHandle = setup();
    await link(byHandle.oauth, tokenAnswer(), userAnswer({ real_name: undefined, profile: {} }));
    expect(byHandle.creds[0].accountLabel).toBe('eldar');

    // The label is cosmetic: the identity came with the token answer, so a refused
    // users.info stores the row with no label rather than losing the grant.
    const unlabelled = setup();
    mockFetch.mockResolvedValueOnce(json(tokenAnswer())).mockResolvedValueOnce(json({ ok: false, error: 'missing_scope' }));
    const { verified } = started(unlabelled.oauth);
    expect(await unlabelled.oauth.completeAuthorization(verified, 'code-1')).toBe('connected');
    expect(unlabelled.creds[0]).toMatchObject({ accountId: 'T1:U1', accountLabel: null });
  });

  it('replaces the row on a reconnect rather than adding a second', async () => {
    const { oauth, creds } = setup();
    await link(oauth);
    const { verified } = started(oauth);
    mockFetch
      .mockResolvedValueOnce(json(tokenAnswer('slack-access-2', {}, 'slack-refresh-2')))
      .mockResolvedValueOnce(json(userAnswer({ profile: { real_name: 'Eldar G.', email: 'new@example.test' } })));
    expect(await oauth.completeAuthorization(verified, 'code-2')).toBe('connected');
    expect(creds).toHaveLength(1);
    expect(decryptSecret(creds[0].secret, KEY, slots.credential(creds[0], 'secret'))).toBe('slack-access-2');
    expect(creds[0].accountLabel).toBe('Eldar G.');
  });

  it('fails the connect when Slack refuses the code or names no team or person, storing nothing', async () => {
    const { oauth, creds } = setup();
    const { verified } = started(oauth);
    mockFetch.mockResolvedValueOnce(json({ ok: false, error: 'invalid_code' }));
    expect(await oauth.completeAuthorization(verified, 'spent')).toBe('auth-failed');

    mockFetch.mockResolvedValueOnce(json({ ok: true, authed_user: { id: 'U1', access_token: 'a' } }));
    expect(await oauth.completeAuthorization(verified, 'code')).toBe('auth-failed');

    mockFetch.mockResolvedValueOnce(json({ ok: true, team: { id: 'T1' }, authed_user: { access_token: 'a' } }));
    expect(await oauth.completeAuthorization(verified, 'code')).toBe('auth-failed');

    mockFetch.mockResolvedValueOnce(json({ ok: true, team: { id: 'T1' }, authed_user: { id: 'U1' } }));
    expect(await oauth.completeAuthorization(verified, 'code')).toBe('auth-failed');
    expect(creds).toHaveLength(0);
  });

  it('answers the stored token without any call, and a refused one with no refresh token immediately', async () => {
    const { oauth, creds, credential } = setup();
    await link(oauth);
    mockFetch.mockReset();
    credential.findFirst.mockClear();

    expect(await oauth.tokenFor(USER)).toBe('slack-access-1');
    expect(mockFetch).not.toHaveBeenCalled();

    // Refused, and no refresh token to trade: null on the first read. A lease
    // loop would show as more than one `findFirst` and a `updateMany` that sets
    // `refreshingUntil` on a row no refresh can ever clear.
    expect(await oauth.tokenFor(USER, 'slack-access-1')).toBeNull();
    expect(credential.findFirst).toHaveBeenCalledTimes(2);
    expect(credential.updateMany).not.toHaveBeenCalled();
    expect(creds[0].refreshingUntil).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refreshes once for a refused token when Slack had issued a refresh token, and clears the lease', async () => {
    const { oauth, creds } = setup();
    await link(oauth, tokenAnswer('slack-access-1', {}, 'slack-refresh-1'));
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(json({ ok: true, access_token: 'slack-access-2', refresh_token: 'slack-refresh-2' }));

    expect(await oauth.tokenFor(USER, 'slack-access-1')).toBe('slack-access-2');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const body = new URLSearchParams(mockFetch.mock.calls[0][1]!.body as string);
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('slack-refresh-1');
    // The rotated pair replaced the old one, the lease is released and the expiry stays null.
    expect(decryptSecret(creds[0].refreshSecret, KEY, slots.credential(creds[0], 'refresh_secret'))).toBe('slack-refresh-2');
    expect(creds[0].refreshingUntil).toBeNull();
    expect(creds[0].expiresAt).toBeNull();

    // A refused refresh releases the lease and answers null rather than spinning.
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(json({ ok: false, error: 'invalid_refresh_token' }));
    expect(await oauth.tokenFor(USER, 'slack-access-2')).toBeNull();
    expect(creds[0].refreshingUntil).toBeNull();
  });

  it('unlinks only the caller’s Slack row, and the status never carries a secret', async () => {
    const { oauth, creds } = setup();
    await link(oauth);
    creds.push({ ...creds[0], id: 'other-slack', userId: OTHER, accountId: 'T1:U9' });
    creds.push({
      ...creds[0],
      id: 'plaud-row',
      userId: USER,
      provider: 'plaud',
      secret: encryptSecret('plaud-token', KEY, slots.credential({ id: 'plaud-row' }, 'secret')),
    });
    // An expiry on the row proves the status does not read one: the contract says always null.
    creds[0].expiresAt = new Date('2026-12-01T12:00:00.000Z');

    const status = await oauth.status(USER);
    expect(status).toEqual({ available: true, connected: true, accountLabel: 'Eldar G.', expiresAt: null });
    const wire = JSON.stringify(status);
    expect(wire).not.toContain('slack-access-1');
    expect(wire).not.toContain('slack-secret');
    expect(wire).not.toContain('gcm2$');

    await oauth.unlink(USER);
    expect(creds.map((c) => c.id).sort()).toEqual(['other-slack', 'plaud-row']);
    // Idempotent: a second disconnect is not an error.
    await expect(oauth.unlink(USER)).resolves.toBeUndefined();
  });
});

describe('SlackController', () => {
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

  it('answers the status and the authorize URL, and the URL is null when Slack is not configured', async () => {
    const { controller: ctrl } = controller();
    expect(await ctrl.status(principal)).toMatchObject({ available: true, connected: false, accountLabel: null, expiresAt: null });

    // The status reads the caller's own row: one connected, one not, so a route
    // that stopped passing `principal.userId` could not answer both.
    const perCaller = controller();
    await link(perCaller.oauth);
    await expect(perCaller.controller.status(principal)).resolves.toMatchObject({ connected: true, accountLabel: 'Eldar G.' });
    await expect(perCaller.controller.status({ userId: OTHER } as never)).resolves.toMatchObject({ connected: false, accountLabel: null });
    const { url } = await ctrl.authorize(principal, '/notes');
    expect(url).toContain('https://slack.com/oauth/v2/authorize?');

    const off = controller({ SLACK_CLIENT_ID: '' }).controller;
    expect(await off.status(principal)).toEqual({ available: false, connected: false, accountLabel: null, expiresAt: null });
    expect(await off.authorize(principal, '/notes')).toEqual({ url: null });
  });

  it('defaults a missing or off-site return path to /notes before it is signed', async () => {
    const { controller: ctrl, oauth } = controller();
    for (const [given, signed] of [
      [undefined, '/notes'],
      ['//evil.test/x', '/notes'],
      ['/notes?tab=slack', '/notes?tab=slack'],
    ] as const) {
      const { url } = await ctrl.authorize(principal, given as string | undefined);
      expect(oauth.verify(new URL(url!).searchParams.get('state')!)).toMatchObject({ returnTo: signed });
    }
  });

  it('deletes the grant and answers 204 — twice, without touching anyone else', async () => {
    const { controller: ctrl, oauth, creds } = controller();
    // A method call cannot prove the decorator; the metadata is what Nest reads to answer 204.
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, SlackController.prototype.unlink)).toBe(204);
    await link(oauth);
    creds.push({ ...creds[0], id: 'other-slack', userId: OTHER });
    await expect(ctrl.unlink(principal)).resolves.toBeUndefined();
    expect(creds.map((c) => c.id)).toEqual(['other-slack']);
    await expect(ctrl.unlink(principal)).resolves.toBeUndefined();
  });

  it('lands the browser on the Slack landing page for a success, and on error for every refusal', async () => {
    const { controller: ctrl, oauth, creds } = controller();
    const { state } = started(oauth);
    mockFetch.mockResolvedValueOnce(json(tokenAnswer())).mockResolvedValueOnce(json(userAnswer()));

    const res = { redirect: vi.fn() };
    await ctrl.callback({ headers: { cookie: 'kn_token=starter' } } as never, res as never, state, 'code-1');
    expect(redirectOf(res)).toBe('https://web.example.test/oauth/slack?outcome=connected&returnTo=%2Fnotes');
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
      expect(redirectOf(refused)).toBe(`https://web.example.test/oauth/slack?${landing}`);
    }
    expect(creds).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('refuses the callback entirely when the notes ceiling is off', async () => {
    const { controller: ctrl, oauth, creds } = controller({ NOTES_ENABLED: false });
    const res = { redirect: vi.fn() };
    const { state } = started(oauth);
    await ctrl.callback({ headers: { cookie: 'kn_token=starter' } } as never, res as never, state, 'code-1');
    expect(redirectOf(res)).toBe('https://web.example.test/oauth/slack?outcome=error');
    expect(creds).toHaveLength(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('answers a declined consent screen as auth-failed and stores nothing', async () => {
    const { controller: ctrl, oauth, creds } = controller();
    const { state } = started(oauth);
    const res = { redirect: vi.fn() };
    await ctrl.callback({ headers: { cookie: 'kn_token=starter' } } as never, res as never, state, undefined);
    expect(redirectOf(res)).toBe('https://web.example.test/oauth/slack?outcome=auth-failed&returnTo=%2Fnotes');
    expect(creds).toHaveLength(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

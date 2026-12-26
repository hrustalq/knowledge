import { randomBytes } from 'node:crypto';
import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Principal } from '../src/auth/principal.js';
import { AclGuard } from '../src/auth/acl.guard.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { PUBLIC_META, SESSION_ONLY_META } from '../src/auth/access.decorator.js';

/**
 * The provider card's *test* (#1494, docs/features/88 § Ingestion): the two
 * `POST /v1/{zoom,slack}/check` routes.
 *
 * The whole promise of these routes is that they **answer a result and never an
 * error**: a live grant names its account, a grant the vendor refuses is
 * refreshed once through the shipped `tokenFor` seam (and a second refusal is
 * `ok: false`, not a 5XX), no grant and an outage are the same `ok: false` with
 * one sentence, a switched-off owner meets the bare 404 every notes route gives,
 * and a caller holding a key instead of a session is refused before the handler
 * runs. The two refusals are deliberately different: 404 says "notes are off for
 * you", 401/403 says "this is a person's session route".
 *
 * The vendor is a mocked `safeFetch`; Postgres is an in-memory stand-in that
 * applies the predicates the code asks with — the owner, the provider/method
 * pair and the guarded refresh's compare-and-swap — and counts its calls, so a
 * case that passes proves the query and the round trip, not the fixture.
 */
vi.mock('../src/common/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
const { safeFetch } = await import('../src/common/safe-fetch.js');
const { encryptSecret } = await import('../src/ai/secret-box.js');
const { slots } = await import('../src/ai/secret-slots.js');
const { ZoomOauthService } = await import('../src/notes/zoom/zoom-oauth.service.js');
const { ZoomController } = await import('../src/notes/zoom/zoom.controller.js');
const { SlackOauthService } = await import('../src/notes/slack/slack-oauth.service.js');
const { SlackController } = await import('../src/notes/slack/slack.controller.js');
const mockFetch = vi.mocked(safeFetch);

const KEY = randomBytes(32);
const USER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const ZOOM_ID = 'zoom-user-1';
const SLACK_ID = 'T1:U1';
const ZOOM_TOKEN = 'zoom-access-1';
const SLACK_TOKEN = 'xoxp-slack-access-1';
const FRESH_ZOOM = 'zoom-access-2';
const FRESH_SLACK = 'xoxp-slack-access-2';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Cred = Record<string, unknown> & {
  id: string;
  userId: string;
  provider: string;
  method: string;
  accountId: string | null;
  accountLabel: string | null;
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
    findFirst: vi.fn(async ({ where }: { where: Where }) => {
      const row = creds.find((c) => matches(c, where));
      return row ? { ...row } : null;
    }),
    update: vi.fn(async ({ where, data }: { where: Where; data: Partial<Cred> }) => {
      const row = creds.find((c) => matches(c, where));
      // Prisma throws P2025 for a miss; a TypeError here would hide which call missed.
      if (!row) throw Object.assign(new Error('P2025 record not found'), { code: 'P2025' });
      return Object.assign(row, data);
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Where; data: Partial<Cred> }) => {
      // Prisma updates **every** row the predicate admits and reports how many:
      // taking the first match would hide a lost discriminator in the refresh's
      // compare-and-swap and answer `1` for a statement that touched nothing else.
      const doomed = creds.filter((c) => matches(c, where));
      for (const row of doomed) Object.assign(row, data);
      return { count: doomed.length };
    }),
    deleteMany: vi.fn(async ({ where }: { where: Where }) => {
      const doomed = creds.filter((c) => matches(c, where));
      for (const row of doomed) creds.splice(creds.indexOf(row), 1);
      return { count: doomed.length };
    }),
  };
  const prisma = { credential, $transaction: async (fn: (tx: unknown) => unknown) => fn({ credential }) };
  const values: Record<string, unknown> = {
    ZOOM_OAUTH_CLIENT_ID: 'zoom-client',
    ZOOM_OAUTH_CLIENT_SECRET: 'zoom-secret',
    SLACK_CLIENT_ID: 'slack-client',
    SLACK_CLIENT_SECRET: 'slack-secret',
    SETTINGS_ENCRYPTION_KEY: KEY.toString('base64'),
    API_PUBLIC_URL: 'https://api.example.test/',
    WEB_BASE_URL: 'https://web.example.test/',
    NOTES_ENABLED: true,
    ...env,
  };
  const config = { get: (key: string) => values[key] };
  return {
    creds,
    prisma,
    config,
    zoom: new ZoomOauthService(config as never, prisma as never),
    slack: new SlackOauthService(config as never, prisma as never),
  };
}

type Store = ReturnType<typeof setup>;

/** A stored grant, sealed exactly as a connect writes it. */
function grant(
  store: Store,
  provider: 'zoom' | 'slack',
  opts: { access: string; refresh?: string | null; accountLabel?: string | null } = { access: '' },
): Cred {
  const row = {
    id: `${provider}-row`,
    userId: USER,
    provider,
    method: 'oauth',
    accountId: provider === 'zoom' ? ZOOM_ID : SLACK_ID,
    accountLabel: opts.accountLabel ?? 'Rec Owner',
    secret: '',
    refreshSecret: null,
    // Zoom's tokenFor only answers a stored token that has time left; Slack's
    // has no expiry at all (null) and answers whatever is stored.
    expiresAt: provider === 'zoom' ? new Date(Date.now() + 3_600_000) : null,
    refreshingUntil: null,
  } as Cred;
  row.secret = encryptSecret(opts.access, KEY, slots.credential(row, 'secret'));
  row.refreshSecret =
    opts.refresh === null
      ? null
      : encryptSecret(opts.refresh ?? `${provider}-refresh-1`, KEY, slots.credential(row, 'refresh_secret'));
  store.creds.push(row);
  return row;
}

/** A controller with the notes switch faked at its one seam. */
function controller(store: Store, enabled = true) {
  const notes = {
    assertEnabled: enabled
      ? vi.fn(async () => undefined)
      : vi.fn(async () => {
          throw new NotFoundException();
        }),
  };
  const tokenAuth = { blocksUnverified: async () => false, resolveSessionCookie: vi.fn(async () => ({ userId: USER })) };
  return {
    notes,
    zoom: new ZoomController(store.zoom, notes as never, store.config as never, tokenAuth as never),
    slack: new SlackController(store.slack, notes as never, store.config as never, tokenAuth as never),
  };
}

const principal = { userId: USER } as never;
const authorizationOf = (call: number) => (mockFetch.mock.calls[call][1]!.headers as Record<string, string>).authorization;
const urlOf = (call: number) => String(mockFetch.mock.calls[call][0]);

afterEach(() => mockFetch.mockReset());

describe('POST /v1/zoom/check', () => {
  it('reads the account back through a live grant and names it', async () => {
    const store = setup();
    grant(store, 'zoom', { access: ZOOM_TOKEN });
    mockFetch.mockResolvedValueOnce(json({ id: ZOOM_ID, email: 'owner@example.test' }));

    const { zoom } = controller(store);
    expect(await zoom.check(principal)).toEqual({ ok: true, accountLabel: 'owner@example.test', message: null });

    // One call, to Zoom's identity endpoint, bearing the stored token.
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(urlOf(0)).toBe('https://api.zoom.us/v2/users/me');
    expect(authorizationOf(0)).toBe(`Bearer ${ZOOM_TOKEN}`);
  });

  it('falls back to the name Zoom reported when the account has no email', async () => {
    const store = setup();
    grant(store, 'zoom', { access: ZOOM_TOKEN });
    mockFetch.mockResolvedValueOnce(json({ id: ZOOM_ID, first_name: 'Rec', last_name: 'Owner' }));

    const { zoom } = controller(store);
    expect(await zoom.check(principal)).toEqual({ ok: true, accountLabel: 'Rec Owner', message: null });
  });

  it('hands a refused token back once, and reads the account again with the refreshed one', async () => {
    const store = setup();
    grant(store, 'zoom', { access: ZOOM_TOKEN });
    mockFetch
      .mockResolvedValueOnce(json({ message: 'Invalid access token' }, 401))
      .mockResolvedValueOnce(json({ access_token: FRESH_ZOOM, refresh_token: 'zoom-refresh-2', expires_in: 3_600 }))
      .mockResolvedValueOnce(json({ id: ZOOM_ID, email: 'refreshed@example.test' }));

    const { zoom } = controller(store);
    expect(await zoom.check(principal)).toEqual({ ok: true, accountLabel: 'refreshed@example.test', message: null });

    // The refresh is Zoom's token endpoint, then the identity read carries the
    // new token — a check that re-read with the refused one would answer 401.
    expect(urlOf(1)).toBe('https://zoom.us/oauth/token');
    expect(urlOf(2)).toBe('https://api.zoom.us/v2/users/me');
    expect(authorizationOf(2)).toBe(`Bearer ${FRESH_ZOOM}`);
    // The grant was rewritten, so the next delivery does not spend a refresh.
    expect(store.creds).toHaveLength(1);
    expect(store.creds[0]!.refreshingUntil).toBeNull();
    expect(String(store.creds[0]!.refreshSecret)).not.toContain('zoom-refresh-2');
  });

  it('answers ok: false with one sentence when the refresh is refused too — never a 5XX', async () => {
    const store = setup();
    grant(store, 'zoom', { access: ZOOM_TOKEN });
    mockFetch
      .mockResolvedValueOnce(json({ message: 'Invalid access token' }, 401))
      .mockResolvedValueOnce(json({ access_token: FRESH_ZOOM, refresh_token: 'zoom-refresh-2' }))
      .mockResolvedValueOnce(json({ message: 'Invalid access token' }, 401));

    const { zoom } = controller(store);
    const answer = await zoom.check(principal);
    expect(answer).toEqual({ ok: false, accountLabel: null, message: 'error.note.providerCheckFailed' });
    // Two identity reads, one refresh: the refusal is handed back exactly once.
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('answers ok: false for a person with no grant, without calling Zoom at all', async () => {
    const store = setup();
    const { zoom } = controller(store);
    expect(await zoom.check(principal)).toEqual({ ok: false, accountLabel: null, message: 'error.note.providerCheckFailed' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('answers ok: false when the read itself fails — an outage is a result, not a throw', async () => {
    // Two seams, both of which must be a result: the store refusing the read,
    // and the vendor fetch throwing on the wire (me() catches, and the refresh
    // that follows throws too, so the grant cannot be rescued either).
    const store = setup();
    grant(store, 'zoom', { access: ZOOM_TOKEN });
    store.prisma.credential.findFirst.mockRejectedValueOnce(new Error('connection terminated'));

    const { zoom } = controller(store);
    await expect(zoom.check(principal)).resolves.toEqual({ ok: false, accountLabel: null, message: 'error.note.providerCheckFailed' });

    const unreachable = setup();
    grant(unreachable, 'zoom', { access: ZOOM_TOKEN });
    mockFetch.mockRejectedValue(new Error('socket hang up'));
    await expect(controller(unreachable).zoom.check(principal)).resolves.toEqual({
      ok: false,
      accountLabel: null,
      message: 'error.note.providerCheckFailed',
    });
  });

  it('is off in an unconfigured deployment, even for a row that exists', async () => {
    // The grant is seeded *and* the deployment unconfigured: a check that read the
    // row regardless of `configured` would answer `ok: true` here and call Zoom,
    // so this is the case that proves the gate rather than the ordinary no-grant.
    const store = setup({ ZOOM_OAUTH_CLIENT_ID: '' });
    grant(store, 'zoom', { access: ZOOM_TOKEN });
    const { zoom } = controller(store);
    expect(await zoom.check(principal)).toEqual({ ok: false, accountLabel: null, message: 'error.note.providerCheckFailed' });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('POST /v1/slack/check', () => {
  it('reads the account back through a live grant and names it', async () => {
    const store = setup();
    grant(store, 'slack', { access: SLACK_TOKEN });
    mockFetch.mockResolvedValueOnce(json({ ok: true, user: { id: 'U1', profile: { real_name: 'Rec Owner' } } }));

    const { slack } = controller(store);
    expect(await slack.check(principal)).toEqual({ ok: true, accountLabel: 'Rec Owner', message: null });

    // `users.info` names a person: the call carries the row's own person id.
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(urlOf(0)).toBe('https://slack.com/api/users.info?user=U1');
    expect(authorizationOf(0)).toBe(`Bearer ${SLACK_TOKEN}`);
  });

  it('keeps the label the connect stored when Slack answers a person with no name', async () => {
    const store = setup();
    grant(store, 'slack', { access: SLACK_TOKEN, accountLabel: 'Stored Name' });
    mockFetch.mockResolvedValueOnce(json({ ok: true, user: { id: 'U1' } }));

    const { slack } = controller(store);
    expect(await slack.check(principal)).toEqual({ ok: true, accountLabel: 'Stored Name', message: null });
  });

  it('hands a refused token back once, and reads the account again with the refreshed one', async () => {
    const store = setup();
    grant(store, 'slack', { access: SLACK_TOKEN, refresh: 'slack-refresh-1' });
    mockFetch
      .mockResolvedValueOnce(json({ ok: false, error: 'token_revoked' }))
      .mockResolvedValueOnce(json({ ok: true, access_token: FRESH_SLACK }))
      .mockResolvedValueOnce(json({ ok: true, user: { id: 'U1', profile: { email: 'refreshed@example.test' } } }));

    const { slack } = controller(store);
    expect(await slack.check(principal)).toEqual({ ok: true, accountLabel: 'refreshed@example.test', message: null });

    expect(urlOf(1)).toBe('https://slack.com/api/oauth.v2.access');
    // The refresh really spent the stored refresh token, Slack's form way.
    const body = new URLSearchParams(mockFetch.mock.calls[1][1]!.body as string);
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('slack-refresh-1');
    expect(body.get('client_id')).toBe('slack-client');
    expect(urlOf(2)).toBe('https://slack.com/api/users.info?user=U1');
    expect(authorizationOf(2)).toBe(`Bearer ${FRESH_SLACK}`);
    // Slack's refusal is a body, never a status: the second read is the proof.
    expect(store.creds[0]!.refreshingUntil).toBeNull();
  });

  it('answers ok: false when the row holds no refresh token to spend, and takes no lease', async () => {
    const store = setup();
    grant(store, 'slack', { access: SLACK_TOKEN, refresh: null });
    mockFetch.mockResolvedValueOnce(json({ ok: false, error: 'token_revoked' }));

    const { slack } = controller(store);
    expect(await slack.check(principal)).toEqual({ ok: false, accountLabel: null, message: 'error.note.providerCheckFailed' });
    // No lease is taken for a refresh that cannot happen, and no second read runs:
    // a stuck `refreshingUntil` would make the next delivery wait for nothing.
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(store.prisma.credential.updateMany).not.toHaveBeenCalled();
    expect(store.creds[0]!.refreshingUntil).toBeNull();
  });

  it('answers ok: false for a person with no grant or an unidentifiable row, without calling Slack', async () => {
    const empty = setup();
    expect(await controller(empty).slack.check(principal)).toEqual({
      ok: false,
      accountLabel: null,
      message: 'error.note.providerCheckFailed',
    });

    // A row that carries no `<team>:<person>` cannot name anyone: refused
    // rather than guessed at, and still without a call. Both a missing account
    // id and one with an empty half are the same refusal — `users.info` needs a
    // person *and* the team that grant was minted for.
    for (const accountId of [null, 'U1', ':U1', 'T1:', 'T1']) {
      const broken = setup();
      grant(broken, 'slack', { access: SLACK_TOKEN }).accountId = accountId;
      expect(await controller(broken).slack.check(principal), String(accountId)).toEqual({
        ok: false,
        accountLabel: null,
        message: 'error.note.providerCheckFailed',
      });
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('answers ok: false when the read itself fails — an outage is a result, not a throw', async () => {
    const store = setup();
    grant(store, 'slack', { access: SLACK_TOKEN });
    store.prisma.credential.findFirst.mockRejectedValueOnce(new Error('connection terminated'));

    const { slack } = controller(store);
    await expect(slack.check(principal)).resolves.toEqual({
      ok: false,
      accountLabel: null,
      message: 'error.note.providerCheckFailed',
    });
  });
});

describe('the two check routes’ contract', () => {
  it('answers 200, is a session route, and takes no user id', async () => {
    const store = setup();
    const { zoom, slack } = controller(store);
    for (const [handler, proto] of [
      [ZoomController.prototype.check, ZoomController],
      [SlackController.prototype.check, SlackController],
    ] as const) {
      // 200 is a result, not a created resource: the metadata is what Nest answers.
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler), proto.name).toBe(200);
      expect(Reflect.getMetadata(SESSION_ONLY_META, handler), proto.name).toBe(true);
      // Not public: the global guard is what makes a caller with no credential a 401.
      expect(Reflect.getMetadata(PUBLIC_META, handler), proto.name).toBeUndefined();
      // The caller's own grant only — `principal` and nothing to point elsewhere.
      expect(handler.length, proto.name).toBe(1);
    }
    // And the handlers exist on the controllers the module mounts.
    expect(typeof zoom.check).toBe('function');
    expect(typeof slack.check).toBe('function');
  });

  it('a switched-off owner meets the bare 404, and the vendor is never called', async () => {
    const store = setup();
    grant(store, 'zoom', { access: ZOOM_TOKEN });
    grant(store, 'slack', { access: SLACK_TOKEN });
    const { zoom, slack, notes } = controller(store, false);
    const zoomCheck = vi.spyOn(store.zoom, 'check');
    const slackCheck = vi.spyOn(store.slack, 'check');

    await expect(zoom.check(principal)).rejects.toBeInstanceOf(NotFoundException);
    await expect(slack.check(principal)).rejects.toBeInstanceOf(NotFoundException);
    expect(notes.assertEnabled).toHaveBeenCalledTimes(2);
    expect(zoomCheck).not.toHaveBeenCalled();
    expect(slackCheck).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('a caller with no credential is a 401, and a key is refused before the handler — not a 404', async () => {
    // Both guards run over the real handler metadata, so the refusals are the
    // ones the route actually meets: `AUTH_MODE` off is the dev principal, and
    // the 401 only exists where a credential is required.
    const request = { headers: {}, query: {}, method: 'POST', params: {}, body: {} };
    const ctx = (principal: Principal | null) =>
      ({
        getHandler: () => ZoomController.prototype.check,
        getClass: () => ZoomController,
        switchToHttp: () => ({ getRequest: () => ({ ...request, principal }) }),
      }) as never;

    const auth = new AuthGuard(new Reflector(), {
      resolve: vi.fn(async (token: string | undefined) => {
        if (!token) throw new UnauthorizedException();
        return { mode: 'session', userId: USER } as Principal;
      }),
      blocksUnverified: () => false,
    } as never);
    await expect(auth.canActivate(ctx(null))).rejects.toBeInstanceOf(UnauthorizedException);

    // A `kn_` key is not a session, so it never reaches `assertEnabled` — which
    // is why the answer is a 403, not the 404 a switched-off owner gets.
    const acl = new AclGuard(new Reflector(), {} as never, {} as never, {} as never);
    await expect(acl.canActivate(ctx({ mode: 'api-key', userId: USER } as Principal))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(acl.canActivate(ctx({ mode: 'session', userId: USER } as Principal))).resolves.toBe(true);
  });

  it('carries the account label and nothing else — no token, no ciphertext, no account id', async () => {
    const store = setup();
    grant(store, 'zoom', { access: ZOOM_TOKEN });
    grant(store, 'slack', { access: SLACK_TOKEN });
    const { zoom, slack } = controller(store);
    mockFetch
      .mockResolvedValueOnce(json({ id: ZOOM_ID, email: 'owner@example.test' }))
      .mockResolvedValueOnce(json({ ok: true, user: { id: 'U1', profile: { real_name: 'Rec Owner' } } }));

    const answers = JSON.stringify([await zoom.check(principal), await slack.check(principal)]);
    expect(answers).toContain('owner@example.test');
    expect(answers).toContain('Rec Owner');
    for (const leak of [ZOOM_TOKEN, SLACK_TOKEN, ZOOM_ID, SLACK_ID, 'U1', 'gcm2$', 'refresh']) {
      expect(answers, leak).not.toContain(leak);
    }
  });
});

describe('the two grants are independent', () => {
  it('a check reads its own provider’s row, never the other person’s', async () => {
    const store = setup();
    // The stranger's row goes in **first**, so a lookup that lost its owner
    // predicate would answer theirs and the case would catch it.
    store.creds.push({
      id: 'their-zoom',
      userId: OTHER,
      provider: 'zoom',
      method: 'oauth',
      accountId: ZOOM_ID,
      accountLabel: 'Theirs',
      secret: encryptSecret('their-token', KEY, slots.credential({ id: 'their-zoom' }, 'secret')),
      refreshSecret: null,
      expiresAt: new Date(Date.now() + 3_600_000),
      refreshingUntil: null,
    } as Cred);
    grant(store, 'zoom', { access: ZOOM_TOKEN });
    mockFetch.mockResolvedValueOnce(json({ id: ZOOM_ID, email: 'mine@example.test' }));

    const { zoom } = controller(store);
    expect(await zoom.check(principal)).toEqual({ ok: true, accountLabel: 'mine@example.test', message: null });
    // The session principal's row is the one that was read.
    expect(authorizationOf(0)).toBe(`Bearer ${ZOOM_TOKEN}`);
  });
});

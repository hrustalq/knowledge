import { hostname } from 'node:os';
import { Test } from '@nestjs/testing';
import { SharedRedis } from '../src/redis/shared-redis.js';
import { ConfigService } from '@nestjs/config';
import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { FRESH_PLATFORM_ACCESS_POLICY as fresh } from '../src/auth/platform-access-policy.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { validateEnv, type Env } from '../src/config/env.js';
import { importAccessPolicy } from '../src/scripts/import-access-policy.js';
import { PRODUCT_VERSION } from '../src/config/version.js';
import { allApisEnforceAccessPolicy, OpsBeaconModule, OPS_PROCESSES_KEY } from '../src/observability/ops-beacon.js';

const base = {
  DATABASE_URL: 'postgresql://x', REDIS_URL: 'redis://x', S3_ENDPOINT: 'http://x', S3_ACCESS_KEY: 'x', S3_SECRET_KEY: 'x',
  S3_BUCKET: 'x', ARCADE_URL: 'http://x', ARCADE_DB: 'x', ARCADE_USER: 'x', ARCADE_PASSWORD: 'x',
  NODE_ENV: 'production', AUTH_MODE: 'api-key',
};
const demo = '11111111-1111-4111-8111-111111111111';
const api = { host: hostname(), pid: process.pid, kind: 'api', version: PRODUCT_VERSION, accessPolicy: 'enforced-v1' };
const field = `api:${api.host}:${api.pid}`;
const beat = (overrides = {}) => JSON.stringify({ ...api, startedAt: new Date(Date.now() - 600_000).toISOString(), at: Date.now(), ...overrides });

function fixture(freshInstall: boolean | null = true) {
  const row = { freshInstall, revision: 0, policy: null as unknown };
  const findUniqueOrThrow = vi.fn(async () => ({ ...row }));
  const updateMany = vi.fn(async ({ where, data }) => {
    if (where.id !== 1 || where.revision !== row.revision) return { count: 0 };
    if ('freshInstall' in where && where.freshInstall !== row.freshInstall) return { count: 0 };
    row.policy = data.policy;
    row.revision = data.revision.increment ? row.revision + data.revision.increment : data.revision;
    return { count: 1 };
  });
  const findFirst = vi.fn(async ({ where }) => where.id === demo ? { id: demo } : null);
  const db = { withTransaction: (fn: () => Promise<unknown>) => fn(), $executeRaw: vi.fn(), user: { findMany: async () => [] }, platformAccessPolicy: { findUniqueOrThrow, updateMany }, workspace: { findFirst } };
  const hgetall = vi.fn(async () => ({ [field]: beat() }));
  const service = (env = {}) => new PlatformAccessPolicyService(
    db as never, new ConfigService<Env, true>(validateEnv({ ...base, ...env })), { client: { hgetall } } as never,
  );
  const migrate = (input: unknown) => importAccessPolicy(db as never, input);
  return { service, migrate, row, updateMany, findUniqueOrThrow, findFirst, hgetall };
}

// Values exported by v0.85.0 with the production auth settings unset.
const defaults = { signupEnabled: true, requireVerifiedEmail: true, workspaceId: demo, role: 'viewer' };

describe('platform access import (#2015, #2064)', () => {
  it.each([
    [false, false, 'invitation-only', 'admin-only'],
    [false, true, 'invitation-only', 'admin-only'],
    [true, false, 'open', 'self-service'],
    [true, true, 'open', 'self-service'],
  ])('preserves signup=%s and verification=%s once across edits and restarts', async (signupEnabled, requireVerifiedEmail, registration, workspaceCreation) => {
    const { service, migrate, findFirst } = fixture(false);
    const policies = service();
    await migrate({ ...defaults, signupEnabled, requireVerifiedEmail });
    await policies.initialize();
    expect(await policies.read()).toEqual({
      revision: 1, policy: { registration, workspaceCreation, requireVerifiedEmail, defaultMembership: { workspaceId: demo, role: 'viewer' } },
    });
    const saved = await policies.replace(1, { ...fresh, workspaceCreation: 'self-service' });
    expect(saved.revision).toBe(2);
    await expect(policies.replace(1, fresh)).rejects.toThrow(ConflictException);
    await expect(migrate(defaults)).rejects.toThrow('revision');
    await service().initialize();
    await service({ NODE_ENV: 'development', AUTH_DEFAULT_ROLE: 'admin' }).initialize();
    expect(await policies.read()).toEqual(saved);
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('refuses incomplete, invalid or unvalidated snapshots without writing', async () => {
    const { migrate, updateMany } = fixture(false);
    for (const patch of [
      { signupEnabled: undefined }, { signupEnabled: 'false' }, { requireVerifiedEmail: undefined },
      { workspaceId: undefined }, { workspaceId: 'wrong' }, { role: undefined }, { role: 'owner' }, { extra: true },
    ]) await expect(migrate({ ...defaults, ...patch })).rejects.toThrow();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('initializes only fresh databases, with separate production and development defaults', async () => {
    const { service, migrate, findFirst } = fixture();
    await expect(migrate(defaults)).rejects.toThrow('fresh_install');
    const policies = service({ AUTH_REQUIRE_VERIFIED_EMAIL: 'false', AUTH_DEFAULT_ROLE: 'admin' });
    await policies.initialize();
    expect(await policies.read()).toEqual({ revision: 1, policy: fresh });
    expect(findFirst).not.toHaveBeenCalled();
    const dev = fixture().service({ NODE_ENV: 'development', AUTH_DEFAULT_ROLE: 'editor' });
    await dev.initialize();
    expect((await dev.read()).policy).toEqual({
      registration: 'open', workspaceCreation: 'self-service', requireVerifiedEmail: false,
      defaultMembership: { workspaceId: demo, role: 'editor' },
    });
  });

  it('imports a selected active grant without substituting the demo for disabled or missing targets', async () => {
    // The legacy bootstrap accepts UUIDs without RFC version or variant bits.
    const workspaceId = '11111111-1111-1111-1111-111111111111';
    const { migrate, findFirst } = fixture(false);
    findFirst.mockResolvedValueOnce({ id: workspaceId });
    const saved = await migrate({ ...defaults, workspaceId, role: 'admin' });
    expect(findFirst).toHaveBeenCalledWith({ where: { id: workspaceId, deletedAt: null }, select: { id: true } });
    expect(saved.policy.defaultMembership).toEqual({ workspaceId, role: 'admin' });
    for (const id of ['', workspaceId]) {
      const skipped = await fixture(false).migrate({ ...defaults, workspaceId: id });
      expect(skipped.policy.defaultMembership).toBeNull();
    }
  });

  it('refuses a second importer that observed the same marker', async () => {
    const { migrate, service, updateMany } = fixture(false);
    const results = await Promise.allSettled([migrate(defaults), migrate({ ...defaults, signupEnabled: false })]);
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({ status: 'fulfilled', value: await service().read() });
  });

  it.each(['production', 'development', 'test'])('blocks uninitialized upgrades and unknown history in %s', async NODE_ENV => {
    const { service, migrate, row, updateMany } = fixture(null);
    const policies = service({ NODE_ENV });
    await expect(policies.initialize()).rejects.toThrow('fresh_install');
    await expect(migrate(defaults)).rejects.toThrow('fresh_install');
    row.freshInstall = false;
    await expect(policies.initialize()).rejects.toThrow('import-access-policy');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('never initializes from missing or invalid persisted state', async () => {
    const { service, row, updateMany, findUniqueOrThrow } = fixture();
    findUniqueOrThrow.mockRejectedValueOnce(new Error('missing marker'));
    await expect(service().initialize()).rejects.toThrow('missing marker');
    row.revision = 2;
    row.policy = { ...fresh, registration: 'unknown' };
    await expect(service().initialize()).rejects.toThrow();
    await expect(service().read()).rejects.toThrow();
    await expect(service().replace(2, fresh)).rejects.toThrow();
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe('access policy write compatibility (#2015)', () => {
  it('advertises local enforcement without certifying an older peer (#2017)', async () => {
    const records: Record<string, string> = {};
    const redis = { client: {
      hset: async (key: string, field: string, value: string) => { if (key === OPS_PROCESSES_KEY) records[field] = value; },
      hgetall: async () => records,
      hdel: async () => undefined,
    } };
    const mod = await Test.createTestingModule({ imports: [OpsBeaconModule.forProcess('api')] })
      .overrideProvider(SharedRedis).useValue(redis).compile();
    try {
      await mod.init();
      expect(JSON.parse(records[field])).toMatchObject({ kind: 'api', accessPolicy: 'enforced-v1' });
      expect(await allApisEnforceAccessPolicy(redis as never)).toBe(true);
      records['api:older:1'] = beat({ host: 'older', pid: 1, accessPolicy: 'storage-v1' });
      expect(await allApisEnforceAccessPolicy(redis as never)).toBe(false);
    } finally {
      await mod.close();
    }
  });

  it('requires this API and every peer to advertise enforcement even at the same product version', async () => {
    const { service, hgetall, updateMany } = fixture();
    const policies = service();
    await policies.initialize();
    const peer = (changes = {}) => beat({ host: 'peer', pid: 1, ...changes });
    const now = Date.now();
    for (const raw of [
      peer({ accessPolicy: undefined }), peer({ accessPolicy: 'storage-v1' }), peer({ accessPolicy: 'unknown' }),
      peer({ at: now - 360_000, accessPolicy: undefined }), peer({ at: now + 60_000 }), peer({ at: now - 90_000 }), peer({ at: 'invalid' }), peer({ startedAt: undefined }), 'bad json',
    ]) {
      hgetall.mockResolvedValueOnce({ [field]: beat(), 'api:peer:1': raw });
      await expect(policies.replace(1, fresh)).rejects.toThrow(ServiceUnavailableException);
    }
    hgetall.mockResolvedValueOnce({}).mockResolvedValueOnce({ 'api:peer:1': peer() }).mockRejectedValueOnce(new Error('offline'));
    for (let i = 0; i < 3; i++) await expect(policies.replace(1, fresh)).rejects.toThrow(ServiceUnavailableException);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(hgetall).toHaveBeenCalledWith(OPS_PROCESSES_KEY);
    hgetall.mockResolvedValueOnce({
      [field]: beat(), 'api:peer:1': peer(),
      'worker:peer:1': peer({ kind: 'worker', accessPolicy: undefined }),
      'api:gone:1': peer({ host: 'gone', at: now - 360_000 }),
    });
    expect(await policies.replace(1, fresh)).toEqual({ revision: 2, policy: fresh });
  });
});

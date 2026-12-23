import { randomBytes, randomUUID } from 'node:crypto';
import { Duplex, PassThrough } from 'node:stream';
import { connect } from 'node:tls';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { job, reply } from '../runner/protocol.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { activeTransaction, runInTransaction } from '../src/prisma/transaction.js';
import { systemScope } from '../src/permissions/access-scope.js';
import { SkillPackageResolver } from '../src/skill-packages/skill-package-resolver.service.js';
import { SkillPolicyService } from '../src/skill-packages/skill-policy.service.js';
import { runSkillPreflight, SKILL_PREFLIGHT_POLICY_VERSION as policyVersion } from '../src/skill-packages/skill-preflight.js';
import { planSkillReview } from '../src/skill-packages/skill-review.js';
import { SkillRunnerClient } from '../src/skill-packages/skill-runner-client.js';
import { SkillScriptBroker, type ScriptInvocation } from '../src/skill-packages/skill-script-broker.service.js';
import { SkillScriptService } from '../src/skill-packages/skill-script.service.js';
import { fixture } from './skill-runner-fixture.js';

vi.mock('node:tls', { spy: true });
afterEach(() => vi.clearAllMocks());

const request = fixture();
const { digest, resources, entry: { path } } = request;
const manifest = resources.map(r => r.file);
const raw = new Map(resources.map(r => [r.file.path, r.bytes]));
const preflight = await runSkillPreflight({ manifest, digest, readFile: path => raw.get(path)! });
const { planned } = planSkillReview(resources.map(r => r.bytes));
const workspaceId = randomUUID();
const projectId = randomUUID();
const agentId = randomUUID();
const installationId = randomUUID();
const activeVersionId = randomUUID();
const taskRole = 'documentation';
const activatedAt = new Date(1000).toISOString();
const key = randomBytes(32);
const input = { path, argv: ['private-argument'], stdin: 'private-input' };
const stream = (text = '') => ({ bytes: Buffer.from(text), truncated: false });
const success = { status: 'exit', exitCode: 0, stdout: stream('hello'), stderr: stream() } as const;

function setup() {
  const principal = { ...DEV_PRINCIPAL, mode: 'session' as const, userId: randomUUID(), isAdmin: false };
  const ctx: ScriptInvocation = {
    invocation: 'explicit', source: { kind: 'agent', agentKey: 'writer' }, principal, runId: randomUUID(),
    invocationId: randomUUID(), workspaceId, audience: { kind: 'private' }, projectId, taskRole,
    loaded: { installationId, activeVersionId, activatedAt, taskRole },
  };
  const review = { versionId: activeVersionId, digest, policyVersion, status: 'passed', runCount: 1, actorId: randomUUID(),
    dueAt: null, failureCode: null, findings: [], preflight, coverage: { complete: true, passiveImages: [], reviewed: planned, planned } };
  const row = { id: installationId, workspaceId, targetKind: 'project', projectId, ownerId: null as string | null,
    activeVersionId, activatedAt: new Date(activatedAt), taskRoles: [taskRole], enabled: true, name: 'example',
    activeVersion: { id: activeVersionId, digest, manifest, reviewAttempts: [review] } };
  const scope = { ...systemScope(workspaceId), userId: principal.userId, readOnly: false };
  const permissions = { scopeFor: async () => scope, requireProjectManage: vi.fn(), whoCanOpen: async () => new Set() };
  const access = { requireRole: vi.fn() };
  const tokens = { isCurrent: vi.fn(async () => true), mcpConnection: vi.fn() };
  const config = { get: vi.fn(() => true) };
  const storage = { readFile: vi.fn(async (_id: string, _version: string, path: string, _signal?: AbortSignal) => raw.get(path)) };
  const audit = { recordRequired: vi.fn() };
  const release = { list: vi.fn(async (): Promise<unknown[]> => []), readFile: vi.fn(async (_id: string, _version: string, path: string) => raw.get(path)) };
  const catalog = { forWorkspace: () => release };
  const claims: { id: string; runId: string; reservedAt: Date; timeoutMs: number; outputBytes: number }[] = [];
  let lock = Promise.resolve();
  const db = {
    // Serialize competing reservations as the workspace advisory lock does.
    withTransaction: (fn: () => Promise<void>) => {
      if (activeTransaction()) return fn();
      const result = lock.then(async () => (await runInTransaction({} as never, fn))[0]);
      lock = result.then(() => undefined, () => undefined);
      return result;
    },
    $queryRaw: vi.fn(async () => [{ now: new Date() }]), $executeRaw: vi.fn(),
    skillScriptInvocation: {
      findUnique: vi.fn(async ({ where }) => claims.find(c => c.id === where.id)),
      findMany: async () => claims,
      create: vi.fn(async ({ data }) => claims.push(data)),
    },
    skillScriptPolicy: { findUnique: vi.fn(async () => ({ enabled: true })) },
    skillScriptEntry: { findMany: vi.fn(async () => [{ id: 'entry', path }]) },
    skillScriptGrant: { findUnique: vi.fn(async () => ({ entryId: 'entry' })) },
    skillInstallation: { findMany: vi.fn(async () => [row]) },
    skillReviewAttempt: { findUnique: vi.fn(async () => review) },
    aiAgent: { findUnique: vi.fn(async () => ({ id: agentId })) },
    project: { findUnique: vi.fn(async () => ({ id: projectId, workspaceId, restricted: false })) },
    document: { findUnique: vi.fn(async () => null) },
  };
  const policy = new SkillPolicyService(db as never, permissions as never, access as never);
  const resolver = new SkillPackageResolver(db as never, policy, permissions as never, tokens as never, catalog as never, storage as never);
  const scripts = new SkillScriptService(db as never, config as never, tokens as never, access as never,
    policy, resolver, catalog as never, storage as never, audit as never);
  const runner = new SkillRunnerClient({ host: 'runner.invalid', port: 443, ca: Buffer.of(1), key });
  const broker = new SkillScriptBroker(db as never, resolver, policy, scripts, tokens as never, runner, audit as never);
  const abort = new AbortController();
  const frames: Buffer[] = [];
  const fake = {
    trusted: true,
    connected: () => {},
    respond: (socket: Duplex) => { socket.push(reply(success)); socket.push(null); },
  };
  vi.mocked(connect).mockImplementation(() => {
    const socket = Object.assign(new Duplex({
      read() {},
      write(frame, _encoding, done) {
        frames.push(frame);
        done();
        fake.respond(socket);
      },
    }), { authorized: fake.trusted });
    queueMicrotask(() => { fake.connected(); socket.emit('secureConnect'); });
    return socket as never;
  });
  const invoke = (args: unknown = input, context = ctx) => broker.invoke(context, args, abort.signal);
  return { ctx, row, review, scope, release, claims, config, db, storage, audit, tokens, permissions, resolver, abort, invoke, frames, fake };
}

describe('authorized script broker', () => {
  const refusals: [string, (f: ReturnType<typeof setup>) => void][] = [
    ['operator ceiling', f => f.config.get.mockReturnValue(false)],
    ['workspace ceiling', f => f.db.skillScriptPolicy.findUnique.mockResolvedValue({ enabled: false })],
    ['implicit request', f => Object.assign(f.ctx, { invocation: null })],
    ['changed caller', f => f.fake.connected = () => { f.db.aiAgent.findUnique.mockResolvedValue({ id: randomUUID() }); }],
    ['lost scope after claim', f => f.db.skillScriptInvocation.create.mockImplementationOnce(async () => { f.scope.readOnly = true; return 1; })],
    ['changed activation during handshake', f => f.fake.connected = () => { f.row.activatedAt = new Date(2000); }],
    ['disabled policy during handshake', f => f.fake.connected = () => { f.config.get.mockReturnValue(false); }],
    ['unknown agent', f => f.db.aiAgent.findUnique.mockResolvedValue(null!)],
    ['missing destination', f => f.ctx.audience = { kind: 'document', documentId: randomUUID() }],
    ['another workspace', f => f.ctx.workspaceId = randomUUID()],
    ['read-only scope', f => f.scope.readOnly = true],
    ['revoked membership', f => f.tokens.isCurrent.mockResolvedValue(false)],
    ['project management', f => f.permissions.requireProjectManage.mockRejectedValue(new ForbiddenException())],
    ['stale activation', f => f.row.activatedAt = new Date()],
    ['failed review', f => f.review.status = 'blocked'],
    ['disabled path', f => f.db.skillScriptEntry.findMany.mockResolvedValue([])],
    ['revoked grant', f => f.db.skillScriptGrant.findUnique.mockResolvedValue(null!)],
    ['role mismatch despite assignment and grant', f => { f.row.taskRoles.push('handoff-ui'); f.ctx.taskRole = 'handoff-ui'; }],
    ['role reassigned', f => f.row.taskRoles = ['handoff-ui']],
    ['personal without opt-in', f => Object.assign(f.row, { targetKind: 'personal', ownerId: f.ctx.principal.userId, projectId: null })],
    ['replaced resource', f => f.storage.readFile.mockResolvedValueOnce(Buffer.from('Changed'))],
    ['unverified channel', f => f.fake.trusted = false],
    ['role revoked during handshake', f => f.fake.connected = () => { f.row.taskRoles = ['handoff-ui']; }],
    ['grant revoked during handshake', f => f.fake.connected = () => { f.db.skillScriptGrant.findUnique.mockResolvedValue(null!); }],
    ['rights revoked during handshake', f => f.fake.connected = () => { f.permissions.requireProjectManage.mockRejectedValue(new ForbiddenException()); }],
  ];
  it.each(refusals)('sends zero frames on %s', async (_, change) => {
    const f = setup();
    change(f);
    expect(await f.invoke()).toMatchObject({ status: 'denied' });
    expect(f.frames).toHaveLength(0);
  });

  it.each([{ endpoint: 'localhost' }, { principal: {} }, { taskRole }, { agentId }, { allowed: true },
    { outputBytes: 16_385 }, { timeoutMs: 5001 }, { argv: ['a'.repeat(4097)] }, { path: '../run' }])
  ('rejects model authority or excessive input %#', async patch => {
    const f = setup();
    expect(await f.invoke({ ...input, ...patch })).toMatchObject({ status: 'denied' });
    expect(f.frames).toHaveLength(0);
    expect(f.claims).toHaveLength(0);
  });

  it('authenticates the exact ordered bytes against the production receiver with a fake executor', async () => {
    const f = setup();
    const connected = vi.fn(() => f.claims.length === 1 && !activeTransaction());
    f.fake.connected = connected;
    expect(await f.invoke()).toMatchObject({ status: 'exit', exitCode: 0, stdout: { text: expect.stringContaining('hello') } });
    expect(connected).toHaveReturnedWith(true);
    const ledger = await mkdtemp(tmpdir() + '/broker-');
    try {
      const channel = new PassThrough();
      const execute = vi.fn(async () => success);
      const result = job(channel, new AbortController(), key, ledger, execute);
      channel.write(f.frames[0]);
      expect(await result).toEqual(success);
      expect(execute).toHaveBeenCalledExactlyOnceWith({ ...request, argv: input.argv, stdin: input.stdin,
        resources: resources.map(r => ({ ...r, bytes: new Uint8Array(r.bytes) })) }, expect.anything());
    } finally {
      await rm(ledger, { recursive: true, force: true });
    }
    expect(f.db.aiAgent.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { workspaceId_key: { workspaceId, key: 'writer' }, enabled: true },
    }));
    expect(f.claims).toHaveLength(1);
    expect(f.db.$executeRaw).toHaveBeenCalledWith(expect.anything(), 'skill-script-budget:' + workspaceId);
    expect(f.audit.recordRequired).toHaveBeenCalledWith(expect.objectContaining({
      params: { invocationId: f.ctx.invocationId, runId: f.ctx.runId, activeVersionId, agentId, path, outcome: 'exit' },
    }));
  });

  it('binds MCP to the live authenticated agents key and user', async () => {
    const f = setup();
    const id = randomUUID();
    f.ctx.source = { kind: 'mcp' };
    expect(await f.invoke()).toEqual({ status: 'denied', reason: 'scope-denied' });
    f.ctx.principal.mode = 'api-key';
    f.ctx.principal.apiKey = { id, workspaceId, scope: 'write', toolsets: ['agents'] };
    f.tokens.mcpConnection.mockResolvedValue(f.ctx.principal);
    expect(await f.invoke()).toMatchObject({ status: 'exit' });
    expect(f.db.skillScriptGrant.findUnique).toHaveBeenCalledWith({ select: { entryId: true }, where: { entryId_grantee_audience: {
      entryId: 'entry', grantee: { kind: 'mcp', connectionId: id, userId: f.ctx.principal.userId }, audience: f.ctx.audience,
    } } });
    f.ctx.invocationId = randomUUID();
    f.tokens.mcpConnection.mockResolvedValue(null);
    expect(await f.invoke()).toMatchObject({ status: 'denied' });
    expect(f.frames).toHaveLength(1);
  });

  it('requires private opt-in even for the personal owner', async () => {
    const f = setup();
    Object.assign(f.row, { targetKind: 'personal', ownerId: f.ctx.principal.userId, projectId: null });
    f.ctx.includePersonal = true;
    f.ctx.audience = { kind: 'workspace' };
    expect(await f.invoke()).toMatchObject({ status: 'denied' });
    f.ctx.audience = { kind: 'private' };
    expect(await f.invoke()).toMatchObject({ status: 'exit' });
    expect(f.frames).toHaveLength(1);
  });

  it('reads release bytes only from the tenant catalog and still requires bypass', async () => {
    const f = setup();
    f.ctx.loaded.activatedAt = null;
    f.release.list.mockResolvedValue([{ installationId, activeVersionId, activatedAt: null, activeDigest: digest,
      files: manifest, target: { kind: 'built-in' }, taskRoles: [taskRole], enabled: true }]);
    f.scope.bypass = false;
    expect(await f.invoke()).toMatchObject({ status: 'denied' });
    expect(f.frames).toHaveLength(0);
    f.scope.bypass = true;
    expect(await f.invoke()).toMatchObject({ status: 'exit' });
    expect(f.release.readFile).toHaveBeenCalledTimes(manifest.length);
    expect(f.storage.readFile).not.toHaveBeenCalled();
    expect(f.db.skillReviewAttempt.findUnique).not.toHaveBeenCalled();
  });

  it('keeps ordinary package loads available with scripts disabled', async () => {
    const f = setup();
    f.config.get.mockReturnValue(false);
    expect(await f.resolver.load(f.ctx, installationId, f.ctx.loaded)).toMatchObject({ text: 'Example' });
    expect(f.frames).toHaveLength(0);
  });
});

describe('one charged attempt', () => {
  it('serializes concurrent duplicates, even with different arguments, and never replays a result', async () => {
    const f = setup();
    const both = await Promise.all([f.invoke(), f.invoke({ path })]);
    expect(both.map(r => r.status).sort()).toEqual(['duplicate', 'exit']);
    expect(f.frames).toHaveLength(1);
    expect(f.claims).toHaveLength(1);
    expect(await f.invoke()).toEqual({ status: 'duplicate' });
    f.db.skillScriptGrant.findUnique.mockResolvedValue(null!);
    expect(await f.invoke()).toMatchObject({ status: 'denied' });
    expect(f.frames).toHaveLength(1);
  });

  it.each([
    ['attempts', 1, 5, 4], ['time', 5000, 5, 3], ['output', 1, 16_384, 3],
  ] as const)('charges competing run and workspace %s before dispatch', async (_, timeoutMs, outputBytes, count) => {
    const f = setup();
    const call = (runId: string) => f.invoke({ path, timeoutMs, outputBytes }, { ...f.ctx, runId, invocationId: randomUUID() });
    const burst = await Promise.all(Array.from({ length: count + 1 }, () => call(f.ctx.runId)));
    expect(burst.filter(r => r.status === 'budget')).toHaveLength(1);
    expect(f.frames).toHaveLength(count);
    const other = await Promise.all(Array.from({ length: count + 1 }, () => call(randomUUID())));
    expect(other.filter(r => r.status === 'budget')).toHaveLength(1);
    expect(f.frames).toHaveLength(2 * count);
    f.db.$queryRaw.mockResolvedValue([{ now: new Date(Date.now() + 61_000) }]);
    expect(await call(f.ctx.runId)).toEqual({ status: 'budget' });
    expect(await call(randomUUID())).toMatchObject({ status: 'exit' });
  });

  it('fails closed if the claim cannot commit or an outer transaction could roll it back', async () => {
    const f = setup();
    f.db.skillScriptInvocation.create.mockRejectedValue(new Error('private failure'));
    expect(await f.invoke()).toMatchObject({ status: 'denied' });
    expect((await runInTransaction({} as never, () => f.invoke()))[0]).toMatchObject({ status: 'denied' });
    expect(f.frames).toHaveLength(0);
  });

  it('closes input on cancellation and discards a racing reply', async () => {
    const f = setup();
    let closed = false;
    f.fake.respond = socket => {
      f.abort.abort();
      closed = socket.destroyed;
      socket.push(reply(success));
    };
    expect(await f.invoke()).toEqual({ status: 'cancelled' });
    expect(closed).toBe(true);
    expect(f.frames).toHaveLength(1);
    expect(f.claims).toHaveLength(1);
  });

  it('propagates cancellation into an outstanding snapshot read', async () => {
    const f = setup();
    f.storage.readFile.mockImplementationOnce((_id, _version, _path, signal: AbortSignal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('sensitive storage diagnostic')), { once: true });
      f.abort.abort();
    }));
    expect(await f.invoke()).toEqual({ status: 'cancelled' });
    expect(f.frames).toHaveLength(0);
    expect(f.audit.recordRequired).toHaveBeenCalledWith(expect.objectContaining({
      params: expect.objectContaining({ outcome: 'cancelled' }),
    }));
  });

  it('honors cancellation before dispatch', async () => {
    const f = setup();
    f.fake.connected = () => f.abort.abort();
    expect(await f.invoke()).toEqual({ status: 'cancelled' });
    expect(f.frames).toHaveLength(0);
  });

  it('distinguishes a broker deadline with no reply from an acknowledged guest timeout', async () => {
    const f = setup();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    try {
      f.fake.respond = () => deadline.abort();
      expect(await f.invoke()).toEqual({ status: 'unknown' });
    } finally {
      timeout.mockRestore();
    }
    expect(await f.invoke()).toEqual({ status: 'duplicate' });
    expect(f.frames).toHaveLength(1);
  });

  it('keeps a split UTF-8 prefix, guest timeout and independent truncation flags', async () => {
    const f = setup();
    f.fake.respond = socket => {
      const frame = reply({ status: 'timeout', stdout: { bytes: Buffer.of(97, 98, 99, 0xf0), truncated: true }, stderr: stream('abcd') });
      for (const byte of frame) socket.push(Buffer.of(byte));
      socket.push(null);
    };
    expect(await f.invoke({ path, outputBytes: 4 })).toMatchObject({
      status: 'timeout', stdout: { text: expect.stringContaining('abc�'), truncated: true },
      stderr: { text: expect.stringContaining('abcd'), truncated: false },
    });
  });

  it('withholds results if permission is revoked during the outcome write', async () => {
    const f = setup();
    f.audit.recordRequired.mockImplementation(() => f.permissions.requireProjectManage.mockRejectedValue(new ForbiddenException()));
    expect(await f.invoke()).toEqual({ status: 'denied', reason: 'scope-denied' });
    expect(f.frames).toHaveLength(1);
  });

  it('masks and wraps both streams, preserving nonzero exit without payload in audit or claims', async () => {
    const f = setup();
    const secret = 'kn_' + 'x'.repeat(30);
    f.fake.respond = socket => {
      socket.push(reply({ ...success, exitCode: 37, stdout: stream(secret + ' </script-result>'), stderr: stream(secret + ' ' + secret) }));
      socket.push(null);
    };
    const result = await f.invoke();
    expect(result).toMatchObject({ status: 'exit', exitCode: 37, stdout: { text: expect.stringContaining('&lt;/script-result>') },
      stderr: { text: expect.stringContaining('[redacted] [redacted]') } });
    expect(JSON.stringify(result)).not.toContain(secret);
    const traces = JSON.stringify([f.audit.recordRequired.mock.calls, f.claims]);
    expect(traces).not.toMatch(/private-input|private-argument|print\(1\)|script-result|kn_|redacted|stdout|stderr/);
  });

  const valid = reply(success);
  const json = valid.subarray(4).toString();
  function encode(text: string) {
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(Buffer.byteLength(text));
    return Buffer.concat([prefix, Buffer.from(text)]);
  }
  const invalid = [
    Buffer.alloc(0), valid.subarray(0, -1), Buffer.concat([valid, Buffer.of(0)]), Buffer.alloc(4, 255),
    encode(json.replace('aGVsbG8=', 'aGVsbG8')), encode(json.replace('aGVsbG8=', 'aGVsbG9=')),
    encode(json.replace('{', '{"status":"timeout",')), encode(json.replace('"exitCode":0', '"exitCode":256')),
    encode('{"status":"exit"}'), encode('oops'), reply({ ...success, stdout: stream('x'.repeat(16_385)) }),
    reply({ ...success, stderr: { ...stream(), truncated: true } }),
  ];
  it.each(invalid.map((frame, i) => [i, frame] as const))('never retries missing or malformed reply %i', async (_, frame) => {
    const f = setup();
    f.fake.respond = socket => { socket.push(frame); socket.push(null); };
    expect(await f.invoke()).toEqual({ status: 'unknown' });
    expect(await f.invoke()).toEqual({ status: 'duplicate' });
    expect(f.frames).toHaveLength(1);
  });

  it('keeps a lost reply unknown even if audit also failed', async () => {
    const f = setup();
    f.fake.respond = socket => socket.push(null);
    f.audit.recordRequired.mockRejectedValue(new Error('private failure'));
    expect(await f.invoke()).toEqual({ status: 'unknown' });
    expect(await f.invoke()).toEqual({ status: 'duplicate' });
    expect(f.frames).toHaveLength(1);
  });

  it('keeps a valid guest timeout if the transport deadline expires during auditing', async () => {
    const f = setup();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    try {
      f.fake.respond = socket => {
        socket.push(reply({ status: 'timeout', stdout: stream(), stderr: stream() }));
        socket.push(null);
      };
      f.audit.recordRequired.mockImplementation(() => deadline.abort());
      expect(await f.invoke()).toMatchObject({ status: 'timeout' });
    } finally {
      timeout.mockRestore();
    }
  });

  it('excludes Knowledge credentials from inputs and both output streams', async () => {
    const f = setup();
    const tokens = ['ko', 'kor', 'koc', 'kscim', 'kt', 'kr', 'kv', 'kn', 'ks'].map(prefix => prefix + '_' + 'a'.repeat(48));
    for (const token of tokens) {
      expect(await f.invoke({ path, argv: [token] })).toMatchObject({ status: 'denied' });
      expect(await f.invoke({ path, stdin: token })).toMatchObject({ status: 'denied' });
    }
    expect(f.claims).toHaveLength(0);
    f.fake.respond = socket => {
      socket.push(reply({ ...success, stdout: stream(tokens.join(' ')), stderr: stream(tokens.join(' ')) }));
      socket.push(null);
    };
    const result = await f.invoke();
    expect(result).toMatchObject({ status: 'exit' });
    for (const token of tokens) expect(JSON.stringify([result, f.audit.recordRequired.mock.calls])).not.toContain(token);
  });

  it('does not relay disconnect diagnostics', async () => {
    const f = setup();
    f.fake.respond = socket => socket.destroy(new Error('private failure'));
    expect(await f.invoke()).toEqual({ status: 'unknown' });
    expect(JSON.stringify(f.audit.recordRequired.mock.calls)).not.toContain('private failure');
    expect(f.frames).toHaveLength(1);
  });
});

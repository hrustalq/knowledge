import { randomBytes, randomUUID } from 'node:crypto';
import { Duplex } from 'node:stream';
import { connect } from 'node:tls';
import { afterEach, vi } from 'vitest';
import { reply } from '../runner/protocol.js';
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
  const permissions = { scopeFor: async () => scope, audienceScope: async () => scope, requireProjectManage: vi.fn(), whoCanOpen: async () => new Set() };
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
  return { broker, catalog, ctx, row, review, scope, release, claims, config, db, storage, audit, tokens, permissions, resolver, abort, invoke, frames, fake };
}

export { setup, request, manifest, input, stream, success, workspaceId, agentId, installationId, activeVersionId,
  taskRole, path, key, resources, digest };

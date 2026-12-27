import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { setup, input, workspaceId, stream, success } from './skill-broker-fixture.js';
import { reply } from '../runner/protocol.js';
import { hashToken } from '../src/auth/auth-tokens.js';
import { DEV_PRINCIPAL, type Principal } from '../src/auth/principal.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { readPageText } from '../src/common/page-text.js';
import { McpController } from '../src/mcp/mcp.controller.js';
import { McpService } from '../src/mcp/mcp.service.js';

const name = 'knowledge_run_skill_script';
const close: (() => void)[] = [];
afterEach(() => { for (const fn of close.splice(0)) fn(); });

async function harness(transport: 'stdio' | 'http', oauth = false) {
  const f = setup();
  const secret = (oauth ? 'ko_' : 'kn_') + randomUUID();
  const user = { ...f.ctx.principal, id: f.ctx.principal.userId, disabledAt: null };
  const key = { id: randomUUID(), userId: user.id, workspaceId, user, scope: 'write', toolsets: ['agents'],
    projectIds: [f.ctx.projectId], keyHash: hashToken(secret), revokedAt: null, expiresAt: null };
  const apiKey = {
    findUnique: async ({ where }) => {
      if (where.keyHash) return where.keyHash === key.keyHash ? key : null;
      return where.id === key.id && where.userId === user.id ? key : null;
    },
    updateMany: async () => {},
  };
  if (oauth) Object.assign(key, { oauthClientId: 'trusted-client', createdAt: new Date(), keyHash: null });
  const oAuthToken = { findUnique: async ({ where }) => where.tokenHash === hashToken(secret)
    ? { kind: 'access', expiresAt: new Date(Date.now() + 60_000), apiKey: key } : null };
  const config = { get: (name: string) => name === 'MCP_OAUTH_ENABLED' ? true : 'api-key' } as never;
  const auth = new TokenAuthService(config, { onboardingRequest: { findFirst: async () => null }, apiKey, oAuthToken } as never, {} as never, {} as never);
  const authenticate = (token: string) => auth.resolve(token, { mcp: true });
  f.tokens.mcpConnection.mockImplementation(auth.mcpConnection.bind(auth));
  const loads = new Set<string>();
  const toolCall = vi.fn();
  const service: McpService = Object.assign(Object.create(McpService.prototype), {
    aiReadable: { enabled: () => false }, discoveryFor: async () => ({}), analytics: { toolCall },
    permissions: { requireResource: vi.fn() },
    access: { requireRole: vi.fn(), workspaceExists: async id => id, workspaceOfProject: async () => workspaceId },
    redis: { client: { set: async k => loads.add(k) && 'OK', exists: async k => Number(loads.has(k)) } },
    packages: f.resolver, scriptBroker: f.broker,
  });
  const disconnect = new AbortController();
  let id = 0;
  let bearer = secret;
  async function connect(principal: Principal) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const { server } = service.buildServer(principal);
    await server.connect(new StdioServerTransport(stdin, stdout));
    disconnect.signal.addEventListener('abort', () => { void server.close(); });
    close.push(() => { void server.close(); });
    return async (body: object) => {
      const response = once(stdout, 'data', { signal: disconnect.signal });
      stdin.write(JSON.stringify(body) + '\n');
      return JSON.parse(String((await response)[0]));
    };
  }
  async function http() {
    const controller = new McpController(service, config, {} as never);
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      Object.assign(req, { body: JSON.parse(Buffer.concat(chunks).toString()) });
      const principal = await authenticate(req.headers.authorization!.slice(7));
      await controller.handle(principal, req as never, res as never);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    close.push(() => { server.close(); server.closeAllConnections(); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error();
    return async (body: object) => {
      const response = await fetch('http://127.0.0.1:' + address.port + '/v1/mcp', {
        method: 'POST', signal: disconnect.signal, headers: { Authorization: 'Bearer ' + bearer, Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return response.json();
    };
  }
  const open = async () => transport === 'http' ? http() : connect(await authenticate(bearer));
  let send = await open();
  const rpc = async (method: string, params = {}) => {
    const response = await send({ jsonrpc: '2.0', id: ++id, method, params });
    if (response.error) return { isError: true };
    return response.result;
  };
  const selection = { workspaceId, projectId: f.ctx.projectId, ...f.ctx.loaded };
  const args = { ...selection, ...input, requestId: randomUUID(), readId: '' };
  async function load(includePersonal = false, taskRole = selection.taskRole) {
    const result = await rpc('tools/call', { name: 'knowledge_load_skill', arguments: { ...selection, includePersonal, taskRole } });
    expect(result.isError).toBeFalsy();
    const body = readPageText(result.content[0].text) as { readId: string };
    args.readId = body.readId;
    args.taskRole = taskRole;
  }
  return { ...f, args, key, loads, toolCall, load, disconnect,
    reconnect: async () => { send = await open(); },
    dev: async () => { send = await connect(DEV_PRINCIPAL); },
    anotherKey: async () => {
      bearer = 'kn_' + randomUUID();
      Object.assign(key, { keyHash: hashToken(bearer), id: randomUUID() });
      send = await open();
    },
    list: async () => (await rpc('tools/list')).tools.find(t => t.name === name),
    run: (patch = {}) => rpc('tools/call', { name, arguments: { ...args, ...patch } }),
  };
}

describe.each(['http', 'stdio'] as const)('%s package script tool', transport => {
  it('uses the authenticated key, protects both streams and deduplicates after reconnect and reload', async () => {
    const f = await harness(transport);
    expect((await f.list()).annotations.readOnlyHint).toBe(false);
    await f.load();
    f.fake.respond = socket => {
      socket.push(reply({ ...success, stdout: { bytes: Buffer.from('Hello'), truncated: true }, stderr: stream('warn') }));
      socket.push(null);
    };
    const result = await f.run({ outputBytes: 5 });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ status: 'exit', exitCode: 0,
      stdout: { text: expect.stringContaining('skill_stdout'), truncated: true },
      stderr: { text: expect.stringContaining('skill_stderr'), truncated: false } });
    expect(f.audit.recordRequired).toHaveBeenCalledWith(expect.objectContaining({
      params: expect.objectContaining({ connectionId: f.key.id }),
    }));
    await f.reconnect();
    await f.load();
    expect(JSON.parse((await f.run()).content[0].text)).toEqual({ status: 'duplicate' });
    expect(f.frames).toHaveLength(1);
    expect(JSON.stringify([f.toolCall.mock.calls, f.claims])).not.toMatch(/private-|Hello|warn|Example|kn_/);
  });

  it('binds OAuth to its live grant row and rejects a later revocation', async () => {
    const f = await harness(transport, true);
    await f.load();
    expect((await f.run()).isError).toBeFalsy();
    expect(f.frames).toHaveLength(1);
    expect(f.audit.recordRequired.mock.calls[0][0].params.connectionId).toBe(f.key.id);
    f.tokens.mcpConnection.mockResolvedValue(null);
    expect((await f.run({ requestId: randomUUID() })).isError).toBe(true);
    expect(f.frames).toHaveLength(1);
  });

  it('requires a fresh UI load even when the same script also serves frontend (#1943)', async () => {
    const f = await harness(transport);
    f.row.taskRoles = ['handoff-frontend', 'handoff-ui'];
    await f.load(false, 'handoff-frontend');
    const offer = vi.spyOn(f.broker, 'canOffer');
    expect((await f.run({ taskRole: 'handoff-ui' })).isError).toBe(true);
    expect(offer).not.toHaveBeenCalled();
    expect(f.frames).toHaveLength(0);
    await f.load(false, 'handoff-ui');
    expect((await f.run()).isError).toBeFalsy();
    expect(f.frames).toHaveLength(1);
  });

  it('rejects mismatched authority, scope, selection, role, path and missing or expired loads', async () => {
    const f = await harness(transport);
    await f.load();
    for (const patch of [{ agentId: randomUUID() }, { connectionId: f.key.id }, { source: { kind: 'agent' } },
      { principal: {} }, { workspaceId: randomUUID() }, { projectId: randomUUID() }, { includePersonal: true },
      { activeVersionId: randomUUID() }, { activatedAt: null }, { taskRole: 'handoff-ui' }, { readId: randomUUID() },
      { path: 'scripts/other.py' }, { timeoutMs: 5001 }, { outputBytes: 16385 }]) {
      expect((await f.run(patch)).isError, JSON.stringify(patch)).toBe(true);
      expect(f.frames).toHaveLength(0);
    }
    f.loads.clear();
    expect((await f.run()).isError).toBe(true);
    expect(f.frames).toHaveLength(0);
  });

  it.each(['another key', 'narrowed', 'revoked', 'reassigned', 'reactivated', 'version'])
  ('denies %s after a valid load', async reason => {
    const f = await harness(transport);
    await f.load();
    if (reason === 'another key') await f.anotherKey();
    if (reason === 'narrowed') f.key.projectIds = [randomUUID()];
    if (reason === 'revoked') f.db.skillScriptGrant.findUnique.mockResolvedValue(null!);
    if (reason === 'reassigned') f.row.taskRoles = ['handoff-ui'];
    if (reason === 'reactivated') f.row.activatedAt = new Date();
    if (reason === 'version') f.row.activeVersionId = randomUUID();
    expect((await f.run()).isError).toBe(true);
    expect(f.frames).toHaveLength(0);
  });

  it('propagates disconnect to the broker before dispatch', async () => {
    const f = await harness(transport);
    await f.load();
    const done = Promise.withResolvers<void>();
    const invoke = f.broker.invoke.bind(f.broker);
    vi.spyOn(f.broker, 'invoke').mockImplementation(async (call, args, signal) => {
      f.disconnect.abort();
      if (!signal.aborted) await once(signal, 'abort');
      const result = await invoke(call, args, signal);
      done.resolve();
      return result;
    });
    await expect(f.run()).rejects.toMatchObject({ name: 'AbortError' });
    await done.promise;
    expect(f.frames).toHaveLength(0);
  });

  it('requires a private personal opt-in on both requests', async () => {
    const f = await harness(transport);
    f.key.projectIds = [];
    await f.reconnect();
    Object.assign(f.row, { targetKind: 'personal', projectId: null, ownerId: f.ctx.principal.userId });
    await f.load(true);
    expect((await f.run()).isError).toBe(true);
    expect(f.frames).toHaveLength(0);
    expect((await f.run({ includePersonal: true })).isError).toBeFalsy();
    expect(f.frames).toHaveLength(1);
  });

  it.each(['read', 'capture', 'excluded'])('hides and refuses keys with scope %s', async scope => {
    const f = await harness(transport);
    await f.load();
    if (scope === 'excluded') f.key.toolsets = ['core'];
    else f.key.scope = scope;
    await f.reconnect();
    expect(await f.list()).toBeUndefined();
    expect((await f.run()).isError).toBe(true);
    expect(f.frames).toHaveLength(0);
  });
});

it('withholds execution on unbound development stdio', async () => {
  const f = await harness('stdio');
  await f.load();
  await f.dev();
  expect(await f.list()).toBeUndefined();
  expect((await f.run()).isError).toBe(true);
  expect(f.frames).toHaveLength(0);
});

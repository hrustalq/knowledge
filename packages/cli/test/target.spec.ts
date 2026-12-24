import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { emptyConfig } from '../src/config.js';
import { CliError } from '../src/errors.js';
import { resolveTarget, validateTarget } from '../src/target.js';
import { KEY, startFixture, type Fixture } from './fixture.js';

const secondProject = '33333333-3333-4333-8333-333333333333';
const bank = '44444444-4444-4444-8444-444444444444';
const connection = 'GET /v1/mcp/connection';

async function setup() {
  const { url, state, close } = await startFixture();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-target-')));
  onTestFinished(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true });
    expect(state.requests.every(request => request.startsWith('GET '))).toBe(true);
    expect(state.createdKeys).toHaveLength(0);
    expect(state.memories).toHaveLength(0);
    expect(state.recalls).toHaveLength(0);
  });
  const { workspaceId, projectId } = state;
  state.sessionProjects.set(secondProject, bank);
  const key: Fixture['state']['keys'][number] = {
    apiKey: KEY + '_pinned', prefix: KEY.slice(0, 11), workspaceId, scope: 'capture',
  };
  state.keys.push(key);
  const cfg = emptyConfig();
  cfg.profiles.default = { url, workspaceId, apiKey: KEY };
  cfg.bindings.push({ root, profile: 'default', workspaceId, projectId });
  const target = resolveTarget(cfg, root, {}, { KNOWLEDGE_API_KEY: key.apiKey });
  const session = 'GET /v1/memory/session?workspaceId=' + workspaceId + '&agentKey=external';
  return { cfg, root, key, state, target, session };
}

function expectRefusal(result: Awaited<ReturnType<typeof validateTarget>>, reason: RegExp) {
  if (result.ok) throw new Error('Unexpectedly accepted the target');
  expect(result.error).toBeInstanceOf(CliError);
  expect(result.error.message).toMatch(reason);
  expect(result.error.message).not.toContain(KEY.slice(0, 11));
}

describe('live target validation', () => {
  it('uses the effective key, accepts an empty eligible bank and checks access again after revocation', async () => {
    const { target, state, session } = await setup();
    const request = session + '&projectId=' + state.projectId;
    const result = await validateTarget(target, 'capture');
    expect(result).toMatchObject({ ok: true, session: { project: { id: null, projectId: state.projectId } } });
    state.sessionProjects.delete(state.projectId);
    expectRefusal(await validateTarget(target, 'capture'), /project/);
    expect(state.requests).toEqual([connection, request, connection, request]);
  });

  it('allows a read key to discover a different explicit project but refuses capture', async () => {
    const { cfg, root, key, session, state } = await setup();
    key.scope = 'read';
    const target = resolveTarget(cfg, root, { apiKey: key.apiKey, project: secondProject }, {});
    expect(await validateTarget(target, 'read')).toMatchObject({ ok: true, session: { project: { id: bank, projectId: secondProject } } });
    expectRefusal(await validateTarget(target, 'capture'), /capture/);
    expect(state.requests).toEqual([connection, session + '&projectId=' + secondProject, connection]);
  });

  it('honors a role downgrade even when the key still permits capture', async () => {
    const { key, target, state, session } = await setup();
    key.access = 'read';
    expectRefusal(await validateTarget(target, 'capture'), /capture/);
    expect((await validateTarget(target, 'read')).ok).toBe(true);
    expect(state.requests).toEqual([connection, connection, session + '&projectId=' + state.projectId]);
  });

  it('preserves an unbound personal session without requiring a project', async () => {
    const { cfg, root, key, session, state } = await setup();
    cfg.bindings = [];
    key.scope = 'write';
    const target = resolveTarget(cfg, root, { apiKey: key.apiKey }, {});
    expect(await validateTarget(target, 'write')).toMatchObject({ ok: true, session: { project: null } });
    expect(state.requests).toEqual([connection, session]);
  });

  it.each([
    [{ workspaceId: null }, /pinned/],
    [{ workspaceId: 'other' }, /workspace/],
    [{ toolsets: ['memory'] }, /REST/],
    [{ scope: 'unknown' }, /write/],
    [{ scope: 'capture' }, /write/],
    [{ apiKey: 'revoked' }, /server/],
  ] as const)('stops before session discovery for an unsuitable credential (case %#)', async (patch, reason) => {
    const { target, state, key } = await setup();
    Object.assign(key, patch);
    expectRefusal(await validateTarget(target, 'write'), reason);
    expect(state.requests).toEqual([connection]);
  });

  it('stops on a project restriction without trying another eligible project or Git', async () => {
    const { target, state, session, key } = await setup();
    key.projectIds = [secondProject];
    expectRefusal(await validateTarget(target, 'read'), /project/);
    expect(state.requests).toEqual([connection, session + '&projectId=' + state.projectId]);
  });

  it.each([
    ['connection', { url: 'https://wrong.test/v1/mcp' }, /server/],
    ['connection', { memory: undefined }, /pinned/],
    ['session', { workspaceId: 'other' }, /workspace/],
    ['session', { project: { bankId: 'project:' + secondProject, projectId: secondProject, id: bank } }, /project/],
  ] as const)('refuses inconsistent discovery responses (case %#)', async (endpoint, patch, reason) => {
    const { target, state } = await setup();
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const res = await globalThis.fetch(url, init);
      if (!String(url).includes('/' + endpoint)) return res;
      return Response.json({ ...await res.json() as object, ...patch });
    };
    expectRefusal(await validateTarget(target, 'read', { fetch }), reason);
    expect(state.requests).toHaveLength(endpoint === 'connection' ? 1 : 2);
  });

  it('refuses redirects and keeps transport errors and echoed keys out of diagnostics', async () => {
    const { target, key } = await setup();
    const calls: RequestInit[] = [];
    const fetch: typeof globalThis.fetch = async (_, init) => {
      calls.push(init!);
      throw new Error('Unavailable ' + key.apiKey);
    };
    expectRefusal(await validateTarget(target, 'read', { fetch }), /server/);
    expect(calls).toMatchObject([{ method: 'GET', redirect: 'error', headers: { authorization: 'Bearer ' + key.apiKey } }]);
  });
});

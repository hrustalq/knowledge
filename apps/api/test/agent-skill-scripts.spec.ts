import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { setup, input, installationId, path, taskRole, key, stream, success, agentId } from './skill-broker-fixture.js';
import { job, reply } from '../runner/protocol.js';
import { selectTurnSkills } from '../src/ai/turn-skills.js';
import { AssistantClient } from '../src/assistant/assistant.client.js';
import { SkillPackageFilesService } from '../src/skill-packages/skill-package-files.service.js';

const name = 'run_skill_script';
function conversation() {
  const f = setup();
  const { principal, projectId, workspaceId, audience } = f.ctx;
  const markPrivate = vi.fn(async () => {});
  const script = { broker: f.broker, request: { installationId, path, requestId: randomUUID() }, agentKey: 'writer' };
  const params: Parameters<typeof selectTurnSkills>[0] = {
    context: { principal, projectId, workspaceId, audience, turn: true },
    files: new SkillPackageFilesService(f.resolver, f.catalog as never, f.storage as never),
    legacy: [], picks: [installationId], pins: [], taskRole, resolver: f.resolver, script,
    message: 'Read the template', markPrivate,
  };
  return { ...f, params, markPrivate, select: () => selectTurnSkills(params) };
}

describe('explicit agent scripts', () => {
  it('offers after an on-demand load, reads a template in a fake executor and charges one normal tool call', async () => {
    const f = conversation();
    f.params.picks = [];
    f.params.sealed = true;
    Object.assign(f.row.activeVersion, { invocation: { explicitOnly: false, description: 'guide' } });
    const turn = await f.select();
    const ledger = await mkdtemp(tmpdir() + '/turn-');
    try {
      const execute = vi.fn(async request => {
        const template = request.resources.find(r => r.file.path === 'templates/sub/file.md');
        return { ...success, stdout: { bytes: template.bytes, truncated: true }, stderr: stream('warn') };
      });
      f.fake.respond = socket => {
        const channel = new PassThrough();
        void job(channel, new AbortController(), key, ledger, execute).then(result => {
          socket.push(reply(result));
          socket.push(null);
        });
        channel.write(f.frames[0]);
      };
      const client = new AssistantClient({} as never);
      const offers: string[][] = [];
      const outputs: string[] = [];
      const calls = [{ name: 'load_skill', args: { installationId } }, { name, args: { ...input, outputBytes: 5 } }];
      const result = await client.toolLoop(2, [], turn.tools, async (tool, args) => {
        const res = await turn.execute(tool, args, taskRole, f.abort.signal);
        outputs.push(res.content);
        return res;
      }, {
        scriptTool: turn.scriptTool,
        complete: async ({ tools }) => {
          offers.push(tools?.map(t => t.function.name) ?? []);
          const call = calls.shift();
          const toolCalls = call ? [{ name: call.name, id: randomUUID(), arguments: JSON.stringify(call.args) }] : [];
          return { content: '', cancelled: false, toolCalls };
        },
      });
      expect(offers[0]).not.toContain(name);
      expect(offers[1]).toContain(name);
      expect(offers[2]).toEqual([]);
      expect(execute).toHaveBeenCalledOnce();
      expect(turn.scriptOutcome).toEqual(JSON.parse(outputs[1]));
      expect(JSON.parse(outputs[1])).toMatchObject({ status: 'exit', exitCode: 0,
        stdout: { text: expect.stringMatching(/skill_stdout[\s\S]*Hello/), truncated: true },
        stderr: { text: expect.stringContaining('warn'), truncated: false } });
      expect(JSON.stringify([result.trace, f.claims, f.audit.recordRequired.mock.calls])).not.toMatch(/private-|warn|Hello|Example/);
      expect(f.frames).toHaveLength(1);
      expect(f.markPrivate).toHaveBeenCalled();
    } finally {
      await rm(ledger, { recursive: true, force: true });
    }
  });

  it('keeps the same claim across a lost response, a fresh provider ID and a rebuilt turn', async () => {
    const f = conversation();
    f.fake.respond = socket => socket.push(null);
    for (const status of ['unknown', 'duplicate']) {
      const turn = await f.select();
      expect(JSON.parse((await turn.execute(name, input, taskRole)).content)).toEqual({ status });
      expect(turn.scriptTool()).toBeUndefined();
    }
    expect(f.frames).toHaveLength(1);
  });

  it('seals an explicitly picked personal package and never exposes it to a shared run', async () => {
    const f = conversation();
    Object.assign(f.row, { targetKind: 'personal', projectId: null, ownerId: f.ctx.principal.userId });
    f.params.context.audience = { kind: 'workspace' };
    await expect(f.select()).rejects.toThrow();
    expect(f.frames).toHaveLength(0);
    f.params.context.audience = { kind: 'private' };
    const turn = await f.select();
    expect(f.markPrivate).toHaveBeenCalled();
    expect((await turn.execute(name, input, taskRole)).ok).toBe(true);
    expect(f.frames).toHaveLength(1);
  });

  it.each(['implicit', 'allowlist', 'disabled', 'other agent', 'revoked', 'activation', 'wrong role', 'cancelled', 'spoof', 'path', 'budget'])
  ('writes zero frames for %s', async reason => {
    const f = conversation();
    if (reason === 'implicit') {
      f.params.script = undefined;
      f.params.picks = [];
      f.params.pins = [installationId];
      Object.assign(f.row, { targetKind: 'workspace', projectId: null });
      Object.assign(f.row.activeVersion, { invocation: { explicitOnly: false, trigger: 'template', description: 'Run scripts' } });
    }
    if (reason === 'allowlist') f.params.allowedTools = ['read_skill_file'];
    if (reason === 'disabled') f.config.get.mockReturnValue(false);
    if (reason === 'other agent') {
      f.params.script!.agentKey = 'second';
      const second = randomUUID();
      f.db.aiAgent.findUnique.mockImplementation(async ({ where }) => ({ id: where.workspaceId_key?.key === 'second' ? second : agentId }));
      f.db.skillScriptGrant.findUnique.mockImplementation(async ({ where }) =>
        where.entryId_grantee_audience.grantee.agentId === agentId ? { entryId: 'entry' } : null);
    }
    const turn = await f.select();
    expect(turn.evidence).toHaveLength(1);
    expect(!!turn.scriptTool()).toBe(!['implicit', 'allowlist', 'disabled', 'other agent'].includes(reason));
    if (reason === 'revoked') f.db.skillScriptGrant.findUnique.mockResolvedValue(null!);
    if (reason === 'activation') f.row.activatedAt = new Date();
    if (reason === 'cancelled') f.abort.abort();
    if (reason === 'budget') {
      const execute = vi.fn();
      const client = new AssistantClient({} as never);
      const call = { name, id: 'call', arguments: JSON.stringify(input) };
      let count = 0;
      const result = await client.toolLoop(0, [], turn.tools, execute, { scriptTool: turn.scriptTool,
        complete: async () => ({ content: '', cancelled: false, toolCalls: count++ ? [] : [call] }) });
      expect(execute).not.toHaveBeenCalled();
      expect(result.trace[0].arguments).toBe('');
    } else {
      const args = { ...input };
      if (reason === 'path') args.path = 'scripts/other.sh';
      if (reason === 'spoof') Object.assign(args, { workspaceId: f.ctx.workspaceId });
      expect((await turn.execute(name, args, reason === 'wrong role' ? 'handoff-ui' : taskRole, f.abort.signal)).ok).toBe(false);
    }
    expect(f.frames).toHaveLength(0);
  });
});

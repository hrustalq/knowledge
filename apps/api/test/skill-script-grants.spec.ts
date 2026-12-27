import { randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { ACCESS_META } from '../src/auth/access.decorator.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { SkillScriptController } from '../src/skill-packages/skill-script.controller.js';
import { ScriptGrantEditDto, ScriptPolicyDto } from '../src/skill-packages/skill-script.dto.js';
import { SkillScriptService } from '../src/skill-packages/skill-script.service.js';
import { maskScriptText } from '../src/skill-packages/skill-script-text.js';
import { validateSkillTree } from '../src/skill-packages/skill-tree.js';

const workspaceId = randomUUID();
const id = randomUUID();
const activeVersionId = randomUUID();
const revision = randomUUID();
const path = 'scripts/run.sh';
const actor = DEV_PRINCIPAL;
const grantee = { kind: 'mcp', connectionId: randomUUID() } as const;
const audience = { kind: 'private' } as const;
const edit = { workspaceId, enabled: true, expectedRevision: revision };

function setup(operator: unknown = true, source = '#!/bin/sh\ntrue') {
  const raw = new Map([['SKILL.md', Buffer.from('Instructions')], [path, Buffer.from(source)]]);
  const tree = validateSkillTree(Array.from(raw, ([path, bytes]) => ({ path, bytes })));
  if (!tree.ok) throw new Error(tree.reason);
  const { digest: activeDigest, files } = tree.manifest;
  const pin = { activeDigest, activeVersionId, activatedAt: null };
  const target = { kind: 'built-in' };
  const input = { ...edit, ...pin, path };
  const request = { ...input, audience, grantee };
  const readFile = vi.fn(async (_id: string, _version: string, path: string) => raw.get(path));
  const inventory = vi.fn(async () => ({ installationId: id, ...pin, target, enabled: true, files }));
  const decide = vi.fn(async () => ({ allowed: true }));
  const recordRequired = vi.fn();
  const runner = { configured: false, run: vi.fn() };
  const db = {
    aiAgent: { findMany: async () => [{ id, name: null, key: 'writer' }] },
    withTransaction: (fn: () => unknown) => fn(), $executeRaw: vi.fn(),
    skillScriptPolicy: { findUnique: async () => ({ enabled: true, revision }), update: vi.fn(), upsert: vi.fn() },
    skillScriptEntry: {
      findMany: vi.fn(async ({ where }) => where.workspaceId === workspaceId && where.activeVersionId === activeVersionId ? [{ id, path }] : []),
      create: vi.fn(), deleteMany: vi.fn(),
    },
    skillScriptGrant: { deleteMany: vi.fn(async () => ({ count: 1 })), findUnique: vi.fn(async () => ({ entryId: id })), upsert: vi.fn() },
  };
  const scripts = new SkillScriptService(db as never, { get: () => operator } as never,
    { isCurrent: async () => true, mcpConnection: async () => actor, scriptConnections: async () => [] } as never,
    { requireRole: vi.fn() } as never, { decide } as never, { inventory } as never,
    { forWorkspace: () => ({ readFile }) } as never, { readFile } as never, { recordRequired } as never, runner as never);
  return { scripts, runner, controller: new SkillScriptController(scripts), pin, input, request, db, inventory, readFile, decide };
}

describe('script consent API (#1928)', () => {
  it.each([
    ['capability', 'viewer', 'query'], ['configure', 'admin', 'body'], ['entry', 'viewer', 'body'],
    ['inspect', 'viewer', 'body'], ['grant', 'viewer', 'body'], ['status', 'viewer', 'body'],
  ] as const)('guards %s by workspace', (name, role, source) => {
    expect(Reflect.getMetadata(ACCESS_META, SkillScriptController.prototype[name])).toMatchObject({ role, source });
  });

  it('masks server credentials in script previews and results', () => {
    const fake = 'kor_' + 'x'.repeat(40);
    expect(maskScriptText('prefix ' + fake)).toBe('prefix [redacted]');
  });

  it('verifies the inventory position and activation without a dispatch, including under a disabled ceiling', async () => {
    const { controller, inventory, pin, runner, readFile, decide } = setup(false);
    const row = await inventory();
    const activatedAt = new Date().toISOString();
    Object.assign(row, { target: { kind: 'workspace', workspaceId }, activatedAt });
    inventory.mockResolvedValue(row);
    const input = { ...pin, workspaceId, activatedAt };
    const index = row.files.findIndex(file => file.path === path);
    const result = await controller.inspect(id, index, input, actor);
    expect(result).toMatchObject({ path, sha256: row.files[index].sha256, runnerConfigured: false,
      entryEnabled: true, reason: 'operator-disabled', interpreter: 'sh', agents: [{ id, name: 'writer' }] });
    expect(JSON.stringify(result)).not.toContain('#!/bin');
    await expect(controller.inspect(id, index, { ...input, activatedAt: new Date(0).toISOString() }, actor)).rejects.toMatchObject({ status: 409 });
    await expect(controller.inspect(id, -1, input, actor)).rejects.toMatchObject({ status: 400 });
    readFile.mockResolvedValue(Buffer.from('different'));
    await expect(controller.inspect(id, index, input, actor)).rejects.toMatchObject({ status: 403 });
    decide.mockResolvedValue({ allowed: false });
    await expect(controller.inspect(id, index, input, actor)).rejects.toMatchObject({ status: 403 });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('requires an explicit revision and boolean, preserves nested discriminators and strips authority assertions', async () => {
    const { request } = setup();
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const body = { type: 'body', metatype: ScriptPolicyDto } as const;
    for (const invalid of [{ workspaceId, enabled: true }, { ...edit, enabled: 'false' }]) {
      await expect(pipe.transform(invalid, body)).rejects.toMatchObject({ status: 400 });
    }
    expect(await pipe.transform({ ...request, allowed: true, ownerId: 'spoof' }, { ...body, metatype: ScriptGrantEditDto })).toEqual(request);
  });

  it.each([false, 'true', null])('requires a validated operator ceiling (%j)', async value => {
    const { controller, db, request, inventory } = setup(value);
    expect(await controller.capability({ workspaceId }, actor)).toMatchObject({ effective: false, reason: 'operator-disabled' });
    await expect(controller.configure(edit, actor)).rejects.toMatchObject({ status: 403 });
    await expect(controller.grant(id, request, actor)).rejects.toMatchObject({ status: 403 });
    expect(await controller.status(id, request, actor)).toMatchObject({ granted: false, denial: 'operator-disabled' });
    expect(inventory).not.toHaveBeenCalled();
    expect(db.skillScriptPolicy.upsert).not.toHaveBeenCalled();
  });

  it('keeps release consent tenant-specific, uses execution bypass and exposes no private snapshot', async () => {
    const { scripts, controller, request, db, decide, pin } = setup();
    await controller.grant(id, request, actor);
    const to = { ...grantee, userId: actor.userId };
    expect(db.skillScriptGrant.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: { entryId: id, grantee: to, audience } }));
    expect(db.skillScriptEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { workspaceId, installationId: id, ...pin, target: { equals: { kind: 'built-in' } } },
    }));
    expect(decide).toHaveBeenCalledWith(actor, 'execute', { kind: 'built-in' }, { workspaceId, shared: false });
    const status = await controller.status(id, request, actor);
    expect(status).toMatchObject({ granted: true, denial: null });
    expect(JSON.stringify(status)).not.toMatch(/path|digest|owner|connection|grantId|instructions|userId/i);
    expect((await scripts.consent(actor, id, { ...request, workspaceId: randomUUID() })).grant).toBeNull();
    decide.mockResolvedValue({ allowed: false });
    expect((await scripts.consent(actor, id, request)).grant).toBeNull();
  });

  it('does not reuse consent for a new built-in publication of identical bytes', async () => {
    const { scripts, request, inventory } = setup();
    const published = await inventory();
    const restored = { ...published, activeVersionId: randomUUID() };
    inventory.mockResolvedValue(restored);
    const next = await scripts.consent(actor, id, { ...request, activeVersionId: restored.activeVersionId });
    expect(next).toMatchObject({ grant: null, enabledPaths: [], denial: 'entry-disabled' });
    expect((await scripts.consent(actor, id, request)).denial).toBe('stale-selection');
  });

  it('withdraws an exact grant without requiring continued access to its destination', async () => {
    const { controller, request, inventory, db } = setup();
    const audience = { kind: 'document', documentId: randomUUID() } as const;
    await controller.grant(id, { ...request, audience, enabled: false }, actor);
    expect(inventory).toHaveBeenCalledWith(expect.objectContaining({ audience: { kind: 'private' } }), id);
    expect(db.skillScriptGrant.deleteMany).toHaveBeenCalledWith({ where: {
      entryId: id, grantee: { equals: { ...grantee, userId: actor.userId } }, audience: { equals: audience },
    } });
  });

  it.each(['scripts/*', 'scripts/a?.sh', 'scripts/[x]', '../scripts/run.sh', 'scripts/../run.sh'])('refuses %s before byte reads', async path => {
    const { controller, input, readFile } = setup();
    await expect(controller.entry(id, { ...input, path }, actor)).rejects.toMatchObject({ status: 400 });
    expect(readFile).not.toHaveBeenCalled();
  });

  it('refuses a reviewed Bash file and suppresses storage errors', async () => {
    const { controller, input, readFile } = setup(true, '#!/bin/bash\ntrue');
    await expect(controller.entry(id, input, actor)).rejects.toMatchObject({ response: { reason: 'incompatible-shebang' } });
    readFile.mockRejectedValueOnce(new Error('private URL'));
    await expect(controller.entry(id, input, actor)).rejects.toMatchObject({ response: { reason: 'invalid-snapshot' } });
  });

  it('rejects asserted identity, wildcard agent, ambiguous recipient and oversized audience', async () => {
    const { controller, request, readFile } = setup();
    for (const patch of [
      { grantee: { ...grantee, userId: actor.userId } }, { grantee: { kind: 'agent', agentId: '*' } },
      { grantee: { ...grantee, agentId: randomUUID() } }, { audience: { kind: 'private', documentId: randomUUID() } },
    ]) await expect(controller.grant(id, { ...request, ...patch } as ScriptGrantEditDto, actor)).rejects.toMatchObject({ status: 400 });
    expect(readFile).not.toHaveBeenCalled();
  });

  it('rechecks rights after byte reads and waiting for the transaction', async () => {
    const { controller, input, decide, db } = setup();
    decide.mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce({ allowed: false });
    await expect(controller.entry(id, input, actor)).rejects.toMatchObject({ status: 403 });
    expect(db.skillScriptPolicy.update).not.toHaveBeenCalled();
  });
});

describe('MCP connection verification', () => {
  const key = {
    user: { id: actor.userId }, id, keyHash: 'stored', toolsets: null, scope: 'write', workspaceId, createdAt: new Date(),
  };
  it('rebuilds queued key restrictions after checking registration', async () => {
    const projectId = randomUUID();
    const findFirst = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id, status: 'pending' });
    const apiKey = { findUnique: async () => ({ ...key, projectIds: [projectId] }), updateMany: vi.fn(async () => ({})) };
    const tokens = new TokenAuthService({} as never, { onboardingRequest: { findFirst }, apiKey } as never, null as never, null as never);
    await expect(tokens.runPrincipal(actor, id)).resolves.toMatchObject({
      userId: actor.userId, mode: 'api-key', locale: actor.locale, apiKey: { id, scope: 'write', workspaceId, projectIds: [projectId] },
    });
    await expect(tokens.runPrincipal(actor, id)).rejects.toMatchObject({ status: 403 });
    expect(apiKey.updateMany).toHaveBeenCalledTimes(1);
  });

  it('lists only owner-bound agent connections within the workspace and project, without credentials', async () => {
    const projectId = randomUUID();
    const good = { ...key, name: 'Editor', projectIds: [projectId], toolsets: ['agents'] };
    const findMany = vi.fn(async () => [good, { ...good, toolsets: ['core'] }, { ...good, purpose: 'install' },
      { ...good, workspaceId: randomUUID() }, { ...good, keyHash: null }, { ...good, projectIds: [randomUUID()] }]);
    const tokens = new TokenAuthService({} as never, { apiKey: { findMany } } as never, null as never, null as never);
    expect(await tokens.scriptConnections({ ...actor, mode: 'api-key' }, workspaceId, projectId)).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
    const owner = { ...actor, mode: 'session' as const };
    expect(await tokens.scriptConnections(owner, workspaceId, projectId)).toEqual([{ id, name: 'Editor' }]);
    expect(await tokens.scriptConnections(owner, workspaceId)).toEqual([]);
    expect(findMany).toHaveBeenCalledWith({ where: expect.objectContaining({ userId: actor.userId, revokedAt: null, scope: 'write' }) });
  });

  function connection(patch: object | null) {
    const findUnique = vi.fn(async () => patch ? { ...key, ...patch } : null);
    const config = { get: (name: string) => name === 'AUTH_MODE' ? 'api-key' : true };
    const tokens = new TokenAuthService(config as never, { onboardingRequest: { findFirst: async () => null }, apiKey: { findUnique } } as never, null as never, null as never);
    const result = tokens.mcpConnection(actor, id);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id, userId: actor.userId } }));
    return result;
  }
  it.each([null, { revokedAt: new Date() }, { expiresAt: new Date(1) }, { keyHash: null }, { purpose: 'install' },
    { toolsets: ['core'] }, { scope: 'read' }, { scope: 'capture' }])('denies invalid key %#', async patch => {
    expect(await connection(patch)).toBeNull();
  });
  it('accepts a live owner-bound OAuth grant for agents without touching last-use time', async () => {
    expect((await connection({ keyHash: null, oauthClientId: 'approved', toolsets: ['agents'] }))?.apiKey)
      .toMatchObject({ id, oauth: { clientId: 'approved' }, workspaceId, scope: 'write' });
  });
});

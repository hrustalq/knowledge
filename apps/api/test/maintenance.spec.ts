import { describe, expect, it, vi } from 'vitest';
import type { AgentRun } from '@prisma/client';
import type { BoardTaskInfo } from '@knowledge/contracts';
import { boardEdit, maintenanceRunners, references, substitute } from '../src/agents/runners/maintenance.js';
import { MaintenancePublishSweeper } from '../src/ai/maintenance-publish.sweeper.js';

const task: BoardTaskInfo = {
  id: 12, version: 4, kind: 'task', title: 'Backup', description: 'Retention is seven days. Keep two copies.',
  parentId: null, status: 'in-progress', related: [8], blockedBy: [3], documentIds: ['d'],
  area: '', tags: [], releaseId: null,
};
const evidence = '#12 depends on #17. Retention is fourteen days.';
const item = { taskId: 12, detail: 'Retention changed', before: 'seven days', after: 'fourteen days', blockedBy: 17, evidence };
const tasks = new Map([task, { ...task, id: 17 }].map(x => [x.id, x]));

describe('maintenance boundaries', () => {
  it('accepts only a unique, small, literal correction', () => {
    expect(substitute(task.description, item)).toBe('Retention is fourteen days. Keep two copies.');
    expect(substitute(task.description.repeat(2), item)).toBeUndefined();
    expect(substitute(task.description, { ...item, after: '' })).toBeUndefined();
    expect(substitute(task.description, { ...item, after: '$& once' })).toContain('$& once');
  });

  it('does not forward arbitrary parameters, login information or internal document links', () => {
    expect(references('[a](https://example.org/doc#h) [b](https://example.org/doc) [c](https://a:b@example.org/) ' +
      '[d](http://example.org/) [e](https://host/documents/42) [f](https://host/?s=12)')).toEqual(['https://example.org/doc']);
  });

  it('requires source evidence, adds edges in the stated direction and never takes model-supplied fields', () => {
    expect(boardEdit(task, { ...item, status: 'done', version: 33, unlinkDocumentIds: ['d'] }, tasks, evidence))
      .toEqual({ taskId: 12, version: 4, description: 'Retention is fourteen days. Keep two copies.', blockedBy: [3, 17] });
    expect(boardEdit(task, item, tasks, 'other')).toBeUndefined();
    expect(boardEdit({ ...task, status: 'done' }, item, tasks, evidence)).toBeUndefined();
    const reverse = '#17 depends on #12';
    expect(boardEdit(task, { ...item, evidence: reverse }, tasks, reverse)).toBeUndefined();
    expect(boardEdit(task, { ...item, blockedBy: 99, after: 'three days' }, tasks, evidence)).toBeUndefined();
  });
});

function fixture() {
  const run = {
    id: 'r', agentKey: 'board-groomer', workspaceId: 'w', projectId: 'p', createdBy: 'u', trigger: 'schedule',
    status: 'succeeded', locale: 'en', input: { maintenanceAction: 'apply' }, createdAt: new Date(),
    findings: [{ documentIds: ['d'] }], details: { maintenance: {
      heads: { d: 'v1' }, edits: [{ index: 0, ...boardEdit(task, item, tasks, evidence)!, status: 'done' }],
    } },
  } as unknown as AgentRun;
  const db = {
    agentRun: { update: vi.fn(), findFirst: vi.fn() },
    project: { findFirst: vi.fn().mockResolvedValue({ id: 'p', restricted: false }) },
    aiAgent: { findFirst: vi.fn().mockResolvedValue({}) },
    document: { findFirst: vi.fn().mockResolvedValue({ defaultBranch: 'main', branches: [{ name: 'main', headRevisionId: 'v1' }] }) },
    boardTask: { findFirst: vi.fn().mockResolvedValue(task) },
  };
  const access = { principalFor: vi.fn().mockResolvedValue({ userId: 'u' }), requireRole: vi.fn() };
  const permissions = { scopeFor: vi.fn().mockResolvedValue({ workspaceId: 'w' }) };
  const board = { saveFromTool: vi.fn(), read: vi.fn().mockResolvedValue({ tasks: [task, { ...task, id: 17 }], documents: [{ id: 'd', title: 'Rules' }] }) };
  const findings = { propose: vi.fn() };
  const publisher = new MaintenancePublishSweeper(...[db, access, permissions, board, findings] as unknown as ConstructorParameters<typeof MaintenancePublishSweeper>);
  return { run, db, access, board, findings, publisher };
}

describe('scheduled publication', () => {
  it('rechecks scope, versions and action, and narrows the patch again', async () => {
    const { run, db, board, publisher } = fixture();
    await publisher.publish(run);
    expect(db.boardTask.findFirst).toHaveBeenCalledWith({ where: { id: 12, projectId: 'p', version: 4, status: { not: 'done' } } });
    expect(board.saveFromTool).toHaveBeenCalledWith({
      taskId: 12, projectId: 'p', version: 4, description: 'Retention is fourteen days. Keep two copies.', blockedBy: [3, 17],
    }, { workspaceId: 'w' });
    await publisher.publish({ ...run, input: db.agentRun.update.mock.calls[0]![0].data.input });
    expect(board.saveFromTool).toHaveBeenCalledTimes(1);
  });

  it.each(['manual', 'demoted', 'disabled', 'stale-page', 'stale-task', 'report', 'cancelled'])('refuses %s', async reason => {
    const { run, db, access, board, publisher } = fixture();
    if (reason === 'manual') run.trigger = 'manual';
    if (reason === 'demoted') access.requireRole.mockRejectedValue(new Error('role'));
    if (reason === 'disabled') db.aiAgent.findFirst.mockResolvedValue(null);
    if (reason === 'stale-page') db.document.findFirst.mockResolvedValue({ defaultBranch: 'main', branches: [] });
    if (reason === 'stale-task') db.boardTask.findFirst.mockResolvedValue(null);
    if (reason === 'report') run.input = { maintenanceAction: 'report' };
    if (reason === 'cancelled') run.status = 'cancelled';
    await publisher.publish(run);
    expect(board.saveFromTool).not.toHaveBeenCalled();
  });

  it('opens proposals only for unhandled drafts of the current revision', async () => {
    const { run, board, findings, publisher } = fixture();
    run.agentKey = 'reconciler';
    run.input = { maintenanceAction: 'propose' };
    const f = { documentIds: ['d'], draft: { markdown: 'fixed' } };
    run.findings = [f, { ...f, mergeRequestId: 'existing' }, { ...f, dismissedAt: 'then' }, { documentIds: ['d'] }];
    await publisher.publish(run);
    expect(findings.propose).toHaveBeenCalledExactlyOnceWith('w', 'r', 0, { userId: 'u' });
    expect(board.saveFromTool).not.toHaveBeenCalled();
  });
});

describe('worker', () => {
  it('stages a board edit without writing and ignores completed tasks', async () => {
    const { db, run, board } = fixture();
    const svc = {
      prisma: db, board, guidance: async () => '', runScope: async () => ({ bypass: true }),
      documents: { getContent: async () => ({ revisionId: 'v1', markdown: evidence }) },
      client: { chat: async () => JSON.stringify({ findings: [item, item, { ...item, taskId: 999 }] }) },
    };
    const runner = maintenanceRunners.find(a => a.key === run.agentKey)!;
    const args = [svc, run, { config: { enabled: true }, missing: [] }, {}, vi.fn()] as unknown as Parameters<typeof runner.run>;
    const result = await runner.run(...args);
    expect(result.details?.maintenance?.edits).toHaveLength(1);
    expect(result.findings).toHaveLength(1);
    expect(board.saveFromTool).not.toHaveBeenCalled();
    db.project.findFirst.mockResolvedValue(null);
    await expect(runner.run(...args)).rejects.toThrow();
    expect(board.read).toHaveBeenCalledOnce();
  });
});

describe.each(['fact-checker', 'reconciler'])('%s evidence', key => {
  function check() {
    const { db, run } = fixture();
    run.agentKey = key;
    const agent = { config: { enabled: true, webAccess: { effective: 'open' } }, enabled: true, missing: [], tools: ['web_fetch', 'code_read'] };
    const response = { ok: true, content: evidence, sources: [{ kind: 'web', title: 'Policy', url: 'https://example.org' }] };
    const markdown = task.description + ' [Policy](https://example.org)';
    const chat = vi.fn().mockResolvedValue(JSON.stringify({ findings: [item] }));
    const svc = {
      prisma: {
        ...db, connector: { findMany: async () => [{ id: 'c' }] },
        document: { findMany: async () => [{ id: 'd', title: 'Page', defaultBranch: 'main', branches: [{ name: 'main', headRevisionId: 'v1' }] }] },
      },
      toolCtx: vi.fn(), runScope: async () => ({ bypass: true }), guidance: async () => '',
      snapshots: { open: async () => ({ name: 'Repo', files: new Map([['retention.go', Buffer.from('retention')]]) }) },
      client: { chat }, documents: { getContent: async () => ({ markdown, revisionId: 'v1' }) },
      registry: { resolve: async () => agent }, web: { fetchPage: vi.fn().mockResolvedValue(response) },
      code: { definitions: () => [{ function: { name: 'code_read' } }], execute: vi.fn().mockResolvedValue(response) },
      callModel: async (...args: Parameters<import('../src/agents/agent-services.js').AgentServices['callModel']>) => {
        await args[3]('code_read', { connectorId: 'wrong', path: 'retention.go' }, 'call');
        return chat();
      },
    };
    const report = vi.fn();
    const runner = maintenanceRunners.find(a => a.key === key)!;
    const args = [svc, run, agent, {}, report] as unknown as Parameters<typeof runner.run>;
    return { run: () => runner.run(...args), svc, report, agent, response };
  }

  it('grounds a small correction in a successfully read source and pins the input revision', async () => {
    const { run, svc } = check();
    const result = await run();
    expect(result.findings[0]?.draft?.markdown).toContain('fourteen days. Keep two copies.');
    expect(result.details?.maintenance?.heads).toEqual({ d: 'v1' });
    if (key === 'reconciler') expect(svc.code.execute.mock.calls[0]![1].connectorId).toBe('c');
    else expect(svc.web.fetchPage).toHaveBeenCalledWith('w', 'https://example.org/', 'open');
  });

  it('rejects ungrounded output and malformed responses', async () => {
    const { run, svc } = check();
    svc.client.chat.mockResolvedValueOnce(JSON.stringify({ findings: [{ ...item, evidence: 'made up content' }] }));
    expect((await run()).findings).toEqual([]);
    svc.client.chat.mockResolvedValueOnce('unreadable');
    await expect(run()).rejects.toThrow();
  });

  it('does not treat a refused source as proof', async () => {
    const { run, response, report } = check();
    response.ok = false;
    expect((await run()).findings).toEqual([]);
    expect(report).toHaveBeenCalledWith({ warning: expect.any(String) });
  });

  it('respects disabled tools', async () => {
    const { run, svc, agent } = check();
    agent.tools = [];
    await expect(run()).rejects.toThrow();
    expect(svc.web.fetchPage).not.toHaveBeenCalled();
    expect(svc.code.execute).not.toHaveBeenCalled();
  });
});

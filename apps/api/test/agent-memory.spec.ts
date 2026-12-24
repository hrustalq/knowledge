import { describe, expect, it, vi } from 'vitest';
import type { AgentRun } from '@prisma/client';
import type { BuiltInAgentKey } from '@knowledge/contracts';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { AgentExecutor } from '../src/agents/agent.executor.js';
import { AssistantClient } from '../src/assistant/assistant.client.js';
import { BUILT_IN_AGENT_DEFAULTS } from '../src/agents/built-in-agents.js';
import { AGENT_RUNNERS } from '../src/agents/agent-runners.js';
import { MentionRepliesService } from '../src/documents/mention-replies.service.js';
import { AGENT_MENTION_ATTR } from '@knowledge/contracts';

const WS = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';

describe('background agent memory', () => {
  it('grounds the shared model helper and retains the completed run', async () => {
    const client = {
      runWithTools: vi.fn(async () => ({
        content: '{"ok":true}',
        trace: [],
        usage: {
          promptTokens: 1,
          completionTokens: 1,
          totalTokens: 2,
          estimated: false,
        },
      })),
      chat: vi.fn(),
    };
    const memory = {
      ground: vi.fn(async () => ({
        text: '<memories tool="agent-memory">Use bun.</memories>',
        personal: false,
      })),
      remember: vi.fn(async () => undefined),
    };
    const prisma = {
      agentRun: { updateMany: vi.fn(async () => ({ count: 1 })) },
    };
    const args = Array.from({ length: 28 }, () => ({}) as never);
    args[0] = prisma as never;
    args[3] = client as never;
    args[27] = memory as never;
    const executor = new AgentExecutor(...(args as []));
    const key = 'memory-test' as BuiltInAgentKey;
    const previous = AGENT_RUNNERS.get(key);
    AGENT_RUNNERS.set(key, {
      key,
      run: async (svc) => {
        await svc.callModel(
          {
            config: { enabled: true } as never,
            userId: USER,
            operation: 'chat',
            locale: 'en',
          },
          { missing: [], config: {} } as never,
          [{ role: 'user', content: 'Check the project constraints.' }],
          vi.fn(),
          [],
        );
        return { summary: 'Requirements checked.', findings: [] };
      },
    });
    const run = {
      id: 'run-memory',
      workspaceId: WS,
      projectId: PROJECT,
      input: { note: 'Check constraints' },
      status: 'running',
    } as unknown as AgentRun;
    const agent = {
      key,
      name: 'Memory test',
      description: '',
      instructions: '',
      config: { enabled: true },
      missing: [],
    } as never;
    const principal = { ...DEV_PRINCIPAL, userId: USER, locale: 'en' as const };
    try {
      await executor.run(run, agent, principal, vi.fn());
    } finally {
      if (previous) AGENT_RUNNERS.set(key, previous);
      else AGENT_RUNNERS.delete(key);
    }

    const [, messages] = client.runWithTools.mock.calls[0]! as unknown as [
      unknown,
      Array<{ content: string }>,
    ];
    expect(messages.at(-1)!.content).toContain(
      '<memories tool="agent-memory">Use bun.</memories>',
    );
    expect(messages.at(-1)!.content).toContain(
      'Check the project constraints.',
    );
    expect(memory.ground).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WS,
        agentKey: key,
        projectId: PROJECT,
        userId: USER,
        query: 'Extra instructions: Check constraints\n\n',
        audience: { kind: 'workspace' },
      }),
    );
    expect(memory.remember).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceId: 'run-memory',
        sourceKind: 'agent-run',
        answer: 'Requirements checked.',
        audience: { kind: 'workspace' },
        shareWithProject: true,
      }),
    );
  });

  it('does not retain a failed run', async () => {
    const memory = {
      ground: vi.fn(async () => ({ text: '', personal: false })),
      remember: vi.fn(async () => undefined),
    };
    const prisma = {
      agentRun: { updateMany: vi.fn(async () => ({ count: 1 })) },
    };
    const args = Array.from({ length: 28 }, () => ({}) as never);
    args[0] = prisma as never;
    args[27] = memory as never;
    const executor = new AgentExecutor(...(args as []));
    const key = 'failed-memory-test' as BuiltInAgentKey;
    const previous = AGENT_RUNNERS.get(key);
    AGENT_RUNNERS.set(key, {
      key,
      run: async () => {
        throw new Error('runner failed');
      },
    });
    const run = {
      id: 'run-failed',
      workspaceId: WS,
      projectId: PROJECT,
      input: {},
      status: 'running',
    } as unknown as AgentRun;
    const agent = {
      key,
      name: 'Failed memory test',
      description: '',
      instructions: '',
      config: { enabled: true },
      missing: [],
    } as never;
    try {
      await expect(
        executor.run(
          run,
          agent,
          { ...DEV_PRINCIPAL, userId: USER, locale: 'en' },
          vi.fn(),
        ),
      ).rejects.toThrow('runner failed');
    } finally {
      if (previous) AGENT_RUNNERS.set(key, previous);
      else AGENT_RUNNERS.delete(key);
    }
    expect(memory.remember).not.toHaveBeenCalled();
  });

  /** Runs `runner` as a one-off agent and reports what memory was asked. */
  async function runWith(
    runner: Parameters<typeof AGENT_RUNNERS.set>[1]['run'],
    over: { input?: unknown; subjectKey?: string | null; remember?: () => Promise<void> } = {},
  ) {
    const memory = {
      ground: vi.fn(async () => ({ text: 'memo', personal: false })),
      remember: vi.fn(over.remember ?? (async () => undefined)),
    };
    const client = {
      runWithTools: vi.fn(async () => ({ content: '{}', trace: [], usage: {} })),
      chat: vi.fn(async () => '{}'),
    };
    const findPages = vi.fn(async () => [{ title: 'Billing service' }]);
    const args = Array.from({ length: 28 }, () => ({}) as never);
    args[0] = {
      agentRun: { updateMany: vi.fn(async () => ({ count: 1 })) },
      document: { findMany: findPages },
    } as never;
    args[3] = client as never;
    args[14] = {
      scopeFor: vi.fn(async () => ({ workspaceId: WS })),
      audienceScope: vi.fn(async () => ({ workspaceId: WS, bypass: false, denied: new Set(['restricted-node']) })),
    } as never;
    args[27] = memory as never;
    const executor = new AgentExecutor(...(args as []));
    const key = 'memory-lazy-test' as BuiltInAgentKey;
    AGENT_RUNNERS.set(key, { key, run: runner });
    try {
      const result = await executor.run(
        { id: 'run-lazy', workspaceId: WS, projectId: PROJECT, subjectKey: over.subjectKey ?? null, input: over.input ?? { note: 'Check' }, status: 'running' } as unknown as AgentRun,
        { key, name: 'Lazy', description: 'A constant description', instructions: '', config: { enabled: true }, missing: [] } as never,
        { ...DEV_PRINCIPAL, userId: USER, locale: 'en' },
        vi.fn(),
      );
      return { memory, client, result, findPages };
    } finally {
      AGENT_RUNNERS.delete(key);
    }
  }
  const viaCallModel: Parameters<typeof AGENT_RUNNERS.set>[1]['run'] = async (svc) => {
    await svc.callModel({ config: { enabled: true } as never, userId: USER, operation: 'chat', locale: 'en' }, { missing: [], config: {} } as never, [{ role: 'user', content: 'x' }], vi.fn(), []);
    await svc.callModel({ config: { enabled: true } as never, userId: USER, operation: 'chat', locale: 'en' }, { missing: [], config: {} } as never, [{ role: 'user', content: 'y' }], vi.fn(), []);
    return { summary: 'done', findings: [] };
  };

  it('recalls once per run, through callModel or the client a runner calls directly (#1167)', async () => {
    expect((await runWith(viaCallModel)).memory.ground).toHaveBeenCalledOnce();
    const direct = await runWith(async (svc) => {
      await svc.client.chat({} as never, [{ role: 'user', content: 'x' }], { json: true });
      await svc.client.chat({} as never, [{ role: 'system', content: 's' }], { json: true });
      return { summary: 'done', findings: [] };
    });
    expect(direct.memory.ground).toHaveBeenCalledOnce();
    const [first, second] = direct.client.chat.mock.calls as unknown as Array<[unknown, Array<{ role: string; content: string }>]>;
    expect(first![1]).toEqual([{ role: 'user', content: 'memo\n\nx' }]);
    expect(second![1].at(-1)).toEqual({ role: 'user', content: 'memo' });
    expect(direct.memory.remember).toHaveBeenCalledOnce();
  });

  it('does not recall on a constant when the run has no brief and no subject page', async () => {
    const { memory, findPages } = await runWith(viaCallModel, { input: {}, subjectKey: 'doc:x' });
    expect(findPages).not.toHaveBeenCalled();
    expect(memory.ground).not.toHaveBeenCalled();
    expect(memory.remember).toHaveBeenCalledWith(expect.objectContaining({ question: 'doc:x' }));
  });

  it('recalls a brief-less run on the titles of its subject pages, as the workspace may read them (#1167)', async () => {
    const page = '44444444-4444-4444-8444-444444444444';
    const { memory, findPages } = await runWith(viaCallModel, { input: {}, subjectKey: `doc:${page}` });
    expect(findPages).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: [page] },
          workspaceId: WS,
          AND: [{ NOT: { restrictedBy: { hasSome: ['restricted-node'] } } }],
        }),
      }),
    );
    expect(memory.ground).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'Billing service', audience: { kind: 'workspace' } }),
    );
  });

  it('settles the run without waiting on retention, and never shares a private run with the project', async () => {
    const { result, memory } = await runWith(viaCallModel, {
      subjectKey: 'memo:m1',
      remember: () => new Promise<void>(() => undefined),
    });
    expect(result.summary).toBe('done');
    expect(memory.remember).toHaveBeenCalledWith(expect.objectContaining({ shareWithProject: false }));
  });
});

describe('mention reply memory (#1167)', () => {
  const PAGE = '55555555-5555-4555-8555-555555555555';

  const question = (key: string) => `Is the retry limit right? <span ${AGENT_MENTION_ATTR}="${key}">@${key}</span>`;

  async function replyToMention(answer: string, agent = { ...BUILT_IN_AGENT_DEFAULTS.curator, tools: [] as string[] }) {
    const prisma = {
      document: { findUnique: vi.fn(async () => ({ workspaceId: WS, projectId: PROJECT, category: null, title: 'Billing' })) },
      $queryRawUnsafe: vi.fn(async () => [{ id: 'comment-1' }]),
      documentThread: {
        findUnique: vi.fn(async () => ({
          anchor: { type: 'text', quote: 'Retry three times.' },
          // #1208: by the time the thread is read, `claim()` has already inserted the
          // agent's own pending, empty placeholder — the question is the comment before it.
          comments: [
            { body: 'Please check retry rules.', authorId: USER, pending: false, agentKey: null },
            { body: 'Unrelated request', authorId: 'other', pending: false, agentKey: null },
            { body: question(agent.key), authorId: USER, pending: false, agentKey: null },
            { body: 'Another response', authorId: USER, pending: false, agentKey: 'other' },
            { body: '', pending: true, agentKey: agent.key },
          ],
        })),
      },
      documentComment: { updateMany: vi.fn(async () => ({ count: 1 })) },
    };
    const client = new AssistantClient({} as never);
    const create = vi.fn().mockResolvedValue({ choices: [{ message: { content: answer } }] });
    if (agent.tools.length) {
      const calls = ['search_knowledge', 'read_document'].map((name, id) => ({
        type: 'function', id: String(id), function: { name, arguments: '{"query":"retries"}' },
      }));
      create.mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: 'Checking…', tool_calls: calls } }] });
    }
    Object.assign(client, { create });
    const readTools = {
      definitions: () => ['search_knowledge', 'read_document'].map(name => ({ type: 'function', function: { name } })),
      execute: vi.fn(async () => ({ content: 'Private tool payload', ok: true })),
    };
    const events = { publish: vi.fn(async () => undefined) };
    const skills = { forTurn: vi.fn(async () => []), renderPrompt: () => '' };
    const memory = {
      ground: vi.fn(async () => ({ text: '<memories>Retries are capped at 3.</memories>', personal: false })),
      remember: vi.fn(async () => undefined),
    };
    const s = new MentionRepliesService(
      prisma as never,
      { resolve: vi.fn(async () => ({ ...agent, enabled: true, config: { enabled: true, model: 'fake', maxToolCalls: 3 }, surfaces: ['interactive'], missing: [], skillIds: [] })) } as never,
      skills as never,
      { assertWithinBudget: vi.fn(async () => undefined) } as never,
      client as never,
      { getContent: vi.fn(async () => ({ markdown: 'Retry three times.' })) } as never,
      events as never,
      {} as never,
      { principalFor: vi.fn(async (userId: string) => ({ userId })) } as never,
      { get: () => false } as never,
      { promptFor: async () => ({ prompt: '', learningIds: [] }) } as never,
      readTools as never,
      memory as never,
    );
    await s.handleMention({
      subject: { kind: 'document', documentId: PAGE },
      threadId: 'thread-1',
      body: question(agent.key),
      documentId: PAGE,
      actorId: USER,
      locale: 'en',
    });
    await vi.waitFor(() => expect(prisma.documentComment.updateMany).toHaveBeenCalled());
    return { create, readTools, events, skills, memory, update: prisma.documentComment.updateMany };
  }

  it('executes only permitted reads under the page audience, publishes once and retains only the answer', async () => {
    const { create, readTools, events, memory, update } = await replyToMention(
      '<|DSML|calls></|DSML|calls>Yes, three retries.', { ...BUILT_IN_AGENT_DEFAULTS.researcher, tools: ['search_knowledge', 'create_document'] },
    );
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0][1].messages[0].content).toContain('suggestion');
    expect(create.mock.calls[0][1].tools).toEqual([{ type: 'function', function: { name: 'search_knowledge' } }]);
    expect(readTools.execute).toHaveBeenCalledExactlyOnceWith('search_knowledge', { query: 'retries' }, expect.objectContaining({
      workspaceId: WS, principal: { userId: USER }, audience: { kind: 'document', documentId: PAGE },
    }));
    expect(events.publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'document.comment.updated', actor: 'researcher' }),
      { userId: USER, threadId: 'thread-1' },
    );
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: { body: 'Yes, three retries.', pending: false },
    }));
    expect(memory.remember).toHaveBeenCalledWith(expect.objectContaining({ answer: 'Yes, three retries.' }));
  });

  it('never publishes or remembers a tool-only reply', async () => {
    const { update, memory } = await replyToMention(
      '<｜DSML｜calls><｜DSML｜invoke name="search_knowledge">' +
      '<｜DSML｜parameter name="query" string="true">временная линия тревоги</｜DSML｜parameter>' +
      '</｜DSML｜invoke><｜DSML｜invoke name="list_document_tree"></｜DSML｜invoke></｜DSML｜calls>',
    );
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: { body: 'mention.failed', pending: false },
    }));
    expect(memory.remember).not.toHaveBeenCalled();
  });

  it('recalls and retains under the page audience, never the personal bank', async () => {
    const { create, skills, memory } = await replyToMention('Yes, three retries.');

    const audience = { kind: 'document', documentId: PAGE };
    expect(memory.ground).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT, userId: USER, audience, query: question('curator') }),
    );
    expect(skills.forTurn).toHaveBeenCalledWith(WS, question('curator'), [], undefined, expect.any(Function));
    const match = skills.forTurn.mock.calls[0][4];
    await match([{ name: 'Retries', description: 'Retry rules' }]);
    const selector = create.mock.calls.at(-1)![1].messages[1].content;
    expect(selector).toContain('please check retry rules.');
    expect(selector).not.toMatch(/Unrelated request|Another response|Retry three times/i);
    const { messages } = create.mock.calls[0][1];
    expect(create.mock.calls[0][1].tools).toBeUndefined();
    expect(messages.at(-1)!.content).toMatch(/^<memories>Retries are capped at 3.<\/memories>\n\n/);
    expect(memory.remember).toHaveBeenCalledWith(
      expect.objectContaining({
        audience,
        sourceKind: 'mention-reply',
        sourceId: 'comment-1',
        question: question('curator'),
        answer: 'Yes, three retries.',
        shareWithProject: true,
      }),
    );
  });
});

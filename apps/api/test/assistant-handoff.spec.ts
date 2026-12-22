import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { AssistantMessageInfo } from '@knowledge/contracts';
import { AssistantService } from '../src/assistant/assistant.service.js';
import { AssistantToolsService } from '../src/assistant/assistant.tools.js';
import {
  HANDOFF_ARGUMENT_CHARS,
  HANDOFF_CALL_CAP,
  HANDOFF_PAGE_CAP,
  handoffGrounding,
} from '../src/assistant/handoff.js';
import { HANDOFF_TARGETS } from '../src/agents/agent-capabilities.js';
import { systemScope } from '../src/permissions/access-scope.js';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';

/**
 * The specialist handoff (#1478, part of #1461).
 *
 * What is pinned:
 * 1. A capable agent still writes; the handoff adds no write tool anywhere.
 * 2. A read-only interactive agent is offered the switch, its prompt names the
 *    matrix's target, and the tool refuses a target the matrix does not list.
 * 3. Accepting carries the intent and the gathered context — the offering
 *    message's cited pages (re-read, current titles) and tool trace — as DATA
 *    in the user turn, filtered and capped, and never as citations of this turn.
 * 4. A declined handoff sends nothing: a turn without `handoffFrom` gets no
 *    block at all.
 * 5. The target's own editor check still refuses a caller without rights.
 * 6. A stale or forged `handoffFrom` is a 400 before anything is stored.
 */

const WS = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const PAGE = '33333333-3333-4333-8333-333333333333';
const GONE = '44444444-4444-4444-8444-444444444444';
const OFFER = '55555555-5555-4555-8555-555555555555';

const READ_ONLY = {
  key: 'researcher',
  instructions: 'You help.',
  tools: ['search_knowledge', 'read_document'],
  surfaces: ['interactive'],
  config: { webAccess: { effective: 'off' } },
  skillIds: [],
};
const WRITER = { ...READ_ONLY, key: 'author', tools: ['search_knowledge', 'create_document', 'propose_update'] };

/** The offering message an accepted handoff continues from. */
function offering(over: Partial<AssistantMessageInfo> = {}): AssistantMessageInfo {
  return {
    id: OFFER,
    threadId: 't-1',
    role: 'assistant',
    content: 'I cannot write pages.',
    toolCalls: [
      { tool: 'search_knowledge', arguments: '{"query":"deploys"}', ok: true },
      { tool: 'read_document', arguments: `{"documentId":"${PAGE}"}`, ok: true },
      { tool: 'request_agent_mode', arguments: '{"intent":"Create the page"}', ok: true },
      { tool: 'render_component', arguments: '{"component":"graph"}', ok: true },
      { tool: 'ask_user', arguments: '{"question":"Which project?"}', ok: true },
    ],
    sources: [
      // The stored title is stale on purpose: the block must print the current one.
      { documentId: PAGE, title: 'Old billing title', cite: 'S1' },
      { kind: 'web', url: 'https://example.com/billing', site: 'example.com', title: 'Billing on the web' },
      {
        kind: 'chat',
        chunkId: 'chunk-1',
        bindingId: 'binding-1',
        title: 'Platform team',
        url: null,
        firstAt: '2026-11-27T09:00:00.000Z',
        lastAt: '2026-11-27T10:00:00.000Z',
      },
      { documentId: GONE, title: 'Salaries', cite: 'S2' },
      // A duplicate page source must not list twice.
      { documentId: PAGE, title: 'Old billing title again', cite: 'S3' },
    ],
    uiBlocks: [],
    prompt: { kind: 'mode-switch', intent: 'Create the page', agent: 'author' },
    citations: [],
    confidence: null,
    createdAt: '2026-11-28T10:00:05.000Z',
    ...over,
  };
}

/** A member's scope that may open PAGE and not GONE. */
const member = {
  workspaceId: WS,
  userId: DEV_PRINCIPAL.userId,
  role: null,
  bypass: false,
  guest: false,
  readOnly: false,
  groupIds: new Set<string>(),
  denied: new Set([GONE]),
  granted: new Set<string>(),
} as never;

function pages(): Record<string, { id: string; workspaceId: string; title: string; projectId: string; path: string; restrictedBy: string[] }> {
  return {
    [PAGE]: { id: PAGE, workspaceId: WS, title: 'Billing today', projectId: 'p-1', path: `/${PAGE}/`, restrictedBy: [] },
    [GONE]: { id: GONE, workspaceId: WS, title: 'Salaries', projectId: 'p-1', path: `/${GONE}/`, restrictedBy: [GONE] },
  };
}

// ---------------------------------------------------------------------------
// handoffGrounding: the block itself
// ---------------------------------------------------------------------------

describe('the handoff context block', () => {
  const read = (id: string) => Promise.resolve(id === GONE ? null : { id, title: `Page ${id}` });

  it('lists pages and calls, drops the unreadable one, and counts it', async () => {
    const block = await handoffGrounding(offering(), read);
    expect(block).toContain('The previous agent gathered this for the same request:');
    expect(block).toContain(`- Pages it cited: "Page ${PAGE}" (documentId ${PAGE})`);
    expect(block).toContain('- Tools it ran: search_knowledge({"query":"deploys"}) ok');
    expect(block).toContain('read_document(');
    expect(block).toContain('- 1 cited page(s) are no longer available to you — do not assume their contents.');
    expect(block).toContain('Re-read any page with read_document before relying on it.');
    // A conversation-shaping call tells the target nothing it cannot see.
    for (const tool of ['request_agent_mode', 'ask_user', 'render_component']) expect(block).not.toContain(`${tool}(`);
    // Never the stored title, and never the unreadable page's title.
    expect(block).not.toContain('Old billing title');
    expect(block).not.toContain('Salaries');
    // One entry for a page cited twice.
    expect(block!.match(new RegExp(`documentId ${PAGE}`, 'g'))).toHaveLength(1);
  });

  it('is null when neither a readable page nor a call remains', async () => {
    expect(
      await handoffGrounding(
        offering({ sources: [{ kind: 'web', url: 'https://x.example', site: 'x.example', title: 'X' }], toolCalls: [] }),
        read,
      ),
    ).toBeNull();
    expect(
      await handoffGrounding(offering({ sources: [], toolCalls: [{ tool: 'ask_user', arguments: '{}', ok: true }] }), read),
    ).toBeNull();
    // An unreadable page alone gathers nothing this turn.
    expect(
      await handoffGrounding(offering({ sources: [{ documentId: GONE, title: 'Salaries' }], toolCalls: [] }), read),
    ).toBeNull();
  });

  it('caps the pages it lists and counts the rest', async () => {
    const many = Array.from({ length: HANDOFF_PAGE_CAP + 2 }, (_, i) => ({ documentId: `page-${i}`, title: `T${i}` }));
    const block = await handoffGrounding(offering({ sources: many, toolCalls: [] }), read);
    expect(block).toContain(`"Page page-${HANDOFF_PAGE_CAP - 1}"`);
    expect(block).not.toContain(`"Page page-${HANDOFF_PAGE_CAP}"`);
    expect(block).toContain('- 2 more cited page(s) are not listed here.');
  });

  it('caps the calls it lists and clips their arguments', async () => {
    const tail = 'TAIL-THAT-MUST-NOT-SHOW';
    const calls = Array.from({ length: HANDOFF_CALL_CAP + 1 }, (_, i) => ({
      tool: `tool_${i}`,
      arguments: `{"blob":"${'a'.repeat(HANDOFF_ARGUMENT_CHARS)}${tail}"}`,
      ok: true,
    }));
    const block = await handoffGrounding(offering({ sources: [], toolCalls: calls }), read);
    expect(block).not.toContain(`tool_${HANDOFF_CALL_CAP}(`);
    expect(block).toContain(`tool_${HANDOFF_CALL_CAP - 1}(`);
    expect(block).not.toContain(tail);
  });
});

// ---------------------------------------------------------------------------
// The tool: the offer, its schema, and the two shapes of the prompt
// ---------------------------------------------------------------------------

function assistantTools() {
  const svc = Object.create(AssistantToolsService.prototype) as AssistantToolsService;
  Object.assign(svc, {
    access: { requireRole: vi.fn(async () => undefined) },
    readTools: { definitions: () => [] },
    code: { definitions: () => [] },
    prisma: { project: { findFirst: vi.fn(async () => ({ id: PROJECT })) } },
    permissions: { scopeFor: vi.fn(async () => systemScope(WS)), requireCreateUnder: vi.fn(async () => undefined) },
    documents: { createDocument: vi.fn(async () => ({ documentId: 'd-1', status: 'published' })) },
    logger: { warn: vi.fn() },
  });
  const internals = svc as unknown as {
    access: { requireRole: ReturnType<typeof vi.fn> };
    documents: { createDocument: ReturnType<typeof vi.fn> };
  };
  return { svc, internals };
}

const names = (svc: AssistantToolsService, mode: 'ask' | 'agent', opts = {}) =>
  svc.definitions(mode, opts).map((d) => d.function.name);

describe('request_agent_mode is offered where it can do something', () => {
  it('is offered in Ask mode, withheld from Agent mode unless the agent cannot write', () => {
    const { svc } = assistantTools();
    expect(names(svc, 'ask')).toContain('request_agent_mode');
    expect(names(svc, 'agent')).not.toContain('request_agent_mode');
    // The offer rule the chat call sites apply: only a write-less turn asks.
    expect(names(svc, 'agent', { handoff: true })).toContain('request_agent_mode');
  });

  it('accepts exactly the matrix handoff targets', () => {
    const { svc } = assistantTools();
    const def = svc.definitions('agent', { handoff: true }).find((d) => d.function.name === 'request_agent_mode');
    const agent = (def!.function.parameters as { properties: { agent: { enum: string[] } } }).properties.agent;
    expect(agent.enum).toEqual(HANDOFF_TARGETS);
    expect(agent.enum).toEqual(['author']);
  });
});

/**
 * The chat call site decides the offer from the agent's own allowlist — the
 * rule is only worth anything if `postMessage` actually applies it.
 */
function offeredFor(agentTools: string[]) {
  const tools = Object.create(AssistantToolsService.prototype) as AssistantToolsService;
  Object.assign(tools, {
    readTools: { definitions: () => [], chatAvailable: async () => false },
    code: { definitions: () => [] },
  });
  const svc = Object.create(AssistantService.prototype) as AssistantService;
  const turn = {
    mode: 'agent',
    agent: { key: 'researcher', tools: agentTools, surfaces: ['interactive'], config: { webAccess: { effective: 'off' }, maxToolCalls: 8 } },
    repos: [],
    taskRepos: [],
    chat: false,
    messages: [],
    labels: { label: () => 'S1', tag: () => undefined },
    collected: new Map(),
    uiBlocks: [],
    emittedUiBlocks: 0,
    prompt: null,
    toolErrors: 0,
    draft: null,
    question: 'q',
    projectId: null,
  };
  let offered: string[] = [];
  Object.assign(svc, {
    openTurn: vi.fn(async () => ({ enabled: true, userMessage: { id: 'm-user' }, thread: { id: 't-1', workspaceId: WS }, turn, call: {} })),
    finishTurn: vi.fn(async () => ({ id: 'm-reply' })),
    client: {
      runWithTools: vi.fn(async (_call: unknown, _messages: unknown, defs: Array<{ function: { name: string } }>) => {
        offered = defs.map((d) => d.function.name);
        return { content: 'ok', trace: [] };
      }),
    },
    tools,
    plugins: { toolsFor: vi.fn(async () => []), isPluginTool: () => false },
    events: { publish: vi.fn(async () => undefined) },
  });
  return { svc, offered: () => offered };
}

describe('the chat call site decides the offer', () => {
  it('offers the switch to a write-less agent and withholds it from a writer', async () => {
    const readOnly = offeredFor(['search_knowledge', 'request_agent_mode']);
    await readOnly.svc.postMessage('t-1', { content: 'Write a page' }, DEV_PRINCIPAL);
    expect(readOnly.offered()).toContain('request_agent_mode');

    // The same allowlist plus one page write: the tool stays named, so the
    // withholding can only come from the offer rule — a gate that always said
    // `true` would hand this agent the switch and fail here.
    const writer = offeredFor(['search_knowledge', 'request_agent_mode', 'create_document']);
    await writer.svc.postMessage('t-1', { content: 'Write a page' }, DEV_PRINCIPAL);
    expect(writer.offered()).not.toContain('request_agent_mode');
  });
});

describe('request_agent_mode names its target', () => {
  const ctx = { principal: DEV_PRINCIPAL, workspaceId: WS, mode: 'agent' as const, agentKey: 'researcher', agentCanWrite: false };

  it('carries the target on the prompt and names it in the note', async () => {
    const { svc } = assistantTools();
    const res = await svc.execute('request_agent_mode', { intent: 'Create the page', agent: 'author' }, ctx);
    expect(res.ok).toBe(true);
    expect(res.prompt).toEqual({ kind: 'mode-switch', intent: 'Create the page', agent: 'author' });
    expect(JSON.parse(res.content)).toMatchObject({ handoffTo: 'author' });
    expect(JSON.parse(res.content).note).toContain('author');
  });

  it('refuses a target that cannot take a page write, or is the agent itself', async () => {
    const { svc } = assistantTools();
    const notATarget = await svc.execute('request_agent_mode', { intent: 'x', agent: 'reviewer' }, ctx);
    expect(notATarget.ok).toBe(false);
    expect(JSON.parse(notATarget.content).error).toContain(`one of: ${HANDOFF_TARGETS.join(', ')}`);
    const self = await svc.execute('request_agent_mode', { intent: 'x', agent: 'author' }, { ...ctx, agentKey: 'author' });
    expect(self.ok).toBe(false);
    expect(JSON.parse(self.content).error).toContain('That is this agent');
  });

  it('requires a target in Agent mode when the agent cannot write', async () => {
    const { svc } = assistantTools();
    const res = await svc.execute('request_agent_mode', { intent: 'Create the page' }, ctx);
    expect(res.ok).toBe(false);
    // Exact: the sentence the brief pins is what the model reads back.
    expect(JSON.parse(res.content).error).toBe('Name the agent to hand off to — this agent cannot write pages.');
  });

  it('keeps the plain Ask → Agent switch byte-identical', async () => {
    const { svc } = assistantTools();
    const plain = await svc.execute('request_agent_mode', { intent: 'Create the page' }, { ...ctx, mode: 'ask', agentCanWrite: true });
    expect(plain.ok).toBe(true);
    expect(plain.prompt).toEqual({ kind: 'mode-switch', intent: 'Create the page' });
    expect(JSON.parse(plain.content)).toEqual({
      shown: true,
      note: 'The user has been offered the switch to Agent mode. End your turn — if they accept, the intent comes back as a new message.',
    });
    // Agent mode with a write-capable agent is the same plain switch, if a
    // provider ever calls the tool it was not offered.
    const capable = await svc.execute('request_agent_mode', { intent: 'x' }, { ...ctx, agentCanWrite: true });
    expect(capable.prompt).toEqual({ kind: 'mode-switch', intent: 'x' });
  });
});

// ---------------------------------------------------------------------------
// The target still writes, and its own editor check still refuses
// ---------------------------------------------------------------------------

describe('the target agent writes on its own turn', () => {
  const ctx = { principal: DEV_PRINCIPAL, workspaceId: WS, mode: 'agent' as const, agentKey: 'author', agentCanWrite: true };

  it('creates the page through the documents service', async () => {
    const { svc, internals } = assistantTools();
    const res = await svc.execute('create_document', { title: 'Runbook', markdown: '# Runbook\n\nRestart the service.' }, ctx);
    expect(res.ok).toBe(true);
    expect(internals.access.requireRole).toHaveBeenCalledWith(DEV_PRINCIPAL, WS, 'editor');
    expect(internals.documents.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: WS, projectId: PROJECT, title: 'Runbook' }),
      DEV_PRINCIPAL.userId,
      { normalizeTemplateHeadings: true },
    );
  });

  it('uses the page title as H1 and nests body headings without gaps', async () => {
    const { svc, internals } = assistantTools();
    const res = await svc.execute('create_document', {
      title: 'Runbook', markdown: '# Runbook\n\n# Setup\n\n### Details\n\n# Deploy',
    }, ctx);
    expect(res.ok).toBe(true);
    expect(internals.documents.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.objectContaining({ text: '## Setup\n\n### Details\n\n## Deploy' }) }),
      DEV_PRINCIPAL.userId,
      { normalizeTemplateHeadings: true },
    );
  });

  it("refuses a caller without editor rights with the check's own message", async () => {
    const { svc, internals } = assistantTools();
    internals.access.requireRole.mockRejectedValueOnce(new ForbiddenException('Requires the editor role in this workspace'));
    const res = await svc.execute('create_document', { title: 'Runbook', markdown: '# Runbook' }, ctx);
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toBe('Requires the editor role in this workspace');
    expect(internals.documents.createDocument).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The prompt: the source-agent clause, and the handoff block in the turn
// ---------------------------------------------------------------------------

function service() {
  const svc = Object.create(AssistantService.prototype) as AssistantService;
  Object.assign(svc, {
    permissions: { scopeFor: vi.fn(async () => member) },
    prisma: { document: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => pages()[where.id] ?? null) } },
    documents: {
      getContent: vi.fn(async () => ({ markdown: '' })),
      breadcrumbsFor: vi.fn(async () => new Map()),
    },
    code: { repositories: vi.fn(async () => []) },
    tasks: { repositories: vi.fn(async () => []) },
    tools: { chatAvailable: vi.fn(async () => false) },
    skills: { forTurn: vi.fn(async () => []), renderPrompt: () => '', forTurnIds: vi.fn(async () => []) },
    learnings: { promptFor: vi.fn(async () => ({ prompt: '' })) },
    threads: { recentHistory: vi.fn(async () => []) },
  });
  const call = svc as unknown as {
    prepareTurn: (...a: unknown[]) => Promise<{
      messages: Array<{ content: string }>;
      collected: Map<string, unknown>;
      passages: Map<string, unknown>;
    }>;
    handoffMessage: (threadId: string, dto: unknown) => Promise<AssistantMessageInfo | null>;
    openTurn: (threadId: string, dto: unknown, principal: unknown) => Promise<unknown>;
  };
  return { svc, call };
}

const thread = { id: 't-1', workspaceId: WS, documentId: null, level: null, modelId: null };

describe('the source-agent clause', () => {
  it('names the matrix target in the prompt of an agent that cannot write', async () => {
    const { call } = service();
    const turn = await call.prepareTurn(thread, { content: 'Write a page' }, 'm-1', READ_ONLY, 'agent', DEV_PRINCIPAL);
    expect(turn.messages[0]!.content).toContain('You cannot create or edit pages.');
    expect(turn.messages[0]!.content).toContain("`agent: 'author'`");
  });

  it('falls back to the author for a custom agent with no matrix row', async () => {
    const { call } = service();
    const custom = { ...READ_ONLY, key: 'our-support-agent' };
    const turn = await call.prepareTurn(thread, { content: 'Write a page' }, 'm-1', custom, 'agent', DEV_PRINCIPAL);
    expect(turn.messages[0]!.content).toContain("`agent: 'author'`");
  });

  it('is absent from an agent that writes itself', async () => {
    const { call } = service();
    const turn = await call.prepareTurn(thread, { content: 'Write a page' }, 'm-1', WRITER, 'agent', DEV_PRINCIPAL);
    const system = turn.messages[0]!.content;
    expect(system).not.toContain('You cannot create or edit pages.');
    // The whole clause, not only its opening sentence: a prompt that still
    // named a handoff target would be handing off work it can do itself.
    expect(system).not.toContain("agent: 'author'");
  });
});

describe('the accepted turn carries the gathered context', () => {
  it('puts the re-read pages and the filtered trace in the user turn, first and wrapped', async () => {
    const { call } = service();
    const prepared = await call.prepareTurn(
      thread,
      { content: 'Create the page' },
      'm-user',
      WRITER,
      'agent',
      DEV_PRINCIPAL,
      undefined,
      true,
      null,
      offering(),
    );
    const system = prepared.messages[0]!.content;
    const user = prepared.messages.at(-1)!.content;

    // DATA, in the user turn, before the request itself.
    expect(user).toMatch(/<documents tool="previous_agent_context">/);
    expect(user.indexOf('previous_agent_context')).toBeLessThan(user.indexOf('Create the page'));
    // The current title, not the stored one.
    expect(user).toContain(`"Billing today" (documentId ${PAGE})`);
    expect(user).not.toContain('Old billing title');
    // Web and chat citations are not page sources.
    expect(user).not.toContain('Billing on the web');
    expect(user).not.toContain('Platform team');
    // The unreadable page is absent and counted, never titled.
    expect(user).not.toContain('Salaries');
    expect(user).toContain('1 cited page(s) are no longer available to you');
    // The trace, without the conversation-shaping calls.
    expect(user).toContain('search_knowledge({"query":"deploys"}) ok');
    for (const tool of ['request_agent_mode', 'ask_user', 'render_component']) expect(user).not.toContain(`${tool}(`);

    // Not citations of this turn: nothing was read, so nothing is citable.
    expect(prepared.collected.size).toBe(0);
    expect(prepared.passages.size).toBe(0);
    // The system prompt says what kind of turn this is, and none of the page text.
    expect(system).toContain('This turn continues a request a previous agent could not complete');
    expect(system).not.toContain('Billing today');
  });

  it('adds no block to a plain turn — a declined handoff sends nothing', async () => {
    const { call } = service();
    const prepared = await call.prepareTurn(thread, { content: 'Create the page' }, 'm-user', WRITER, 'agent', DEV_PRINCIPAL);
    const system = prepared.messages[0]!.content;
    const user = prepared.messages.at(-1)!.content;
    expect(user).toBe('Create the page');
    expect(user).not.toContain('previous_agent_context');
    expect(system).not.toContain('previous agent');
  });
});

describe('handoffFrom is validated before anything is stored', () => {
  function harness(offered: AssistantMessageInfo | null) {
    const { svc, call } = service();
    const appendMessage = vi.fn(async () => ({ id: 'm-user' }));
    Object.assign(svc, {
      turnLevel: vi.fn(async () => null),
      threads: {
        getThreadOrThrow: vi.fn(async () => thread),
        messageInThread: vi.fn(async () => offered),
        appendMessage,
        autoTitle: vi.fn(async () => undefined),
      },
    });
    return { call, appendMessage, threads: (svc as unknown as { threads: { messageInThread: ReturnType<typeof vi.fn> } }).threads };
  }

  const dto = { content: 'Create the page', mode: 'agent', agentKey: 'author', handoffFrom: OFFER };

  it('accepts the offering message the prompt handed off from', async () => {
    const { call } = harness(offering());
    await expect(call.handoffMessage('t-1', dto)).resolves.toMatchObject({ id: OFFER });
  });

  it('refuses a message of another thread, a user turn, a mismatched target, or Ask mode', async () => {
    const mismatched = offering({ prompt: { kind: 'mode-switch', intent: 'x', agent: 'author' } });
    for (const [offered, body] of [
      [null, dto],
      [offering({ role: 'user', prompt: null }), dto],
      [offering({ prompt: { kind: 'form', question: 'q', fields: [] } }), dto],
      // The prompt named one agent, the turn accepted another.
      [mismatched, { ...dto, agentKey: 'reviewer' }],
      // A handoff lands on an Agent turn, never on an Ask one.
      [offering(), { ...dto, mode: 'ask' }],
    ] as const) {
      const { call } = harness(offered as AssistantMessageInfo | null);
      await expect(call.handoffMessage('t-1', body)).rejects.toMatchObject({
        response: { statusCode: 400, reason: 'handoff-stale' },
      });
    }
  });

  it('leaves the user message unstored when the offer is stale', async () => {
    const { call, appendMessage } = harness(null);
    await expect(call.openTurn('t-1', dto, DEV_PRINCIPAL)).rejects.toBeInstanceOf(BadRequestException);
    expect(appendMessage).not.toHaveBeenCalled();
  });

  it('does not even read the thread for a turn that carries no handoffFrom', async () => {
    const { call, threads } = harness(offering());
    await expect(call.handoffMessage('t-1', { content: 'hi' })).resolves.toBeNull();
    expect(threads.messageInThread).not.toHaveBeenCalled();
  });
});

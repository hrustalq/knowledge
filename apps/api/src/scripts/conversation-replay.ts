import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
import { isPageSource, type AssistantMessageInfo } from '@knowledge/contracts';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { z } from 'zod';
import { AssistantThreadsService } from '../assistant/assistant-threads.service.js';
import { AssistantClient } from '../assistant/assistant.client.js';
import { chatHistory, paneHistory, recentPages } from '../assistant/chat-history.js';
import { CiteLabels, finalizeCitations } from '../assistant/citations.js';
import { DEV_PRINCIPAL } from '../auth/principal.js';
import { systemScope } from '../permissions/access-scope.js';
import { factPattern, fixture, offlineSearch, readAgentCase, searchMismatch, type AgentFixture } from './agent-replay.js';

const synthetic = 'retention-resume.json';
export function retentionConversation() {
  const file = new URL('../../scripts/retention-resume.json', import.meta.url);
  return fixture.parse(JSON.parse(readFileSync(file, 'utf8')));
}

const invocation = fixture.shape.calls.element.extend({
  tool: z.string(), error: z.string().nullable(), searches: z.array(z.string()), ok: z.boolean(), durationMs: z.number(),
});
const turn = z.strictObject({
  calls: z.array(invocation), providerCalls: z.int(), durationMs: z.number(),
  answer: z.string(), citations: z.array(z.string()), answerOk: z.boolean(), citationOk: z.boolean(),
  contextOk: z.boolean(), status: z.enum(['succeeded', 'failed', 'cancelled']),
});
const report = z.strictObject({
  case: z.string(), attempt: z.int(), turns: z.array(turn).min(1), failure: z.string().nullable(),
});
type Turn = z.infer<typeof turn>;
type Report = z.infer<typeof report>;
type Page = AgentFixture['calls'][number]['results'][number];

// The session boundary is JSON. Run the normal append and reload mapping on both sides.
function session(rows: string[]) {
  return new AssistantThreadsService({
    $transaction: async (writes: unknown[]) => Promise.all(writes),
    assistantThread: { update: () => undefined },
    assistantMessage: {
      create: ({ data }: { data: object }) => {
        const row = { ...data, id: String(rows.length), createdAt: new Date(0) };
        rows.push(JSON.stringify(row));
        return row;
      },
      findMany: async () => rows.toReversed().map(row => ({ ...JSON.parse(row), createdAt: new Date(0) })),
    },
  } as never, {} as never, {} as never, {} as never);
}

async function followUp(data: AgentFixture, saved: AssistantMessageInfo[], pages: Map<string, Page>) {
  const started = performance.now();
  const { input, reply } = data.resume!;
  // Discard the whole source-derived message on revocation, including its prose.
  const permitted = saved.filter(m => m.sources.filter(isPageSource).every(s => pages.has(s.documentId)));
  const { priorTurns, room } = paneHistory(permitted, null, data.instructions.length + input.length);
  const labels = new CiteLabels();
  const recent = await recentPages({
    document: { findMany: async () => [...pages].map(([id, p]) => ({ id, title: p.title })) },
  } as never, systemScope('offline'), priorTurns, new Set(), room, async id => {
    const page = pages.get(id);
    if (!page) throw new Error('Revoked source');
    return { markdown: page.snippet, revisionId: page.revisionId };
  }, labels, new Map());
  const messages: ChatCompletionMessageParam[] = [
    { role: 'system', content: data.instructions },
    ...chatHistory(priorTurns, room),
    { role: 'user', content: [...recent.blocks, input].join('\n\n') },
  ];
  let prompt: ChatCompletionMessageParam[] = [];
  let providerCalls = 0;
  const result = await new AssistantClient({} as never).toolLoop(0, messages, [], async () => {
    throw new Error('Unexpected follow-up tool');
  }, {
    complete: async request => {
      if (++providerCalls !== 1) throw new Error('Unexpected provider call');
      prompt = structuredClone(request.messages);
      return { content: reply, toolCalls: [], cancelled: false };
    },
  });
  const final = finalizeCitations(result.content, labels.known());
  const citations = recent.sources.filter(s => final.citedLabels.has(s.cite!)).map(s => pages.get(s.documentId)!.documentId);
  const contextOk = prompt.every(m => m.role !== 'tool' && !('tool_calls' in m) &&
    !String(m.content).includes('<documents tool="search_knowledge">')) &&
    data.expected.facts.every(f => prompt.some(m => m.role === 'assistant' && factPattern(f).test(String(m.content)))) &&
    data.expected.citations.every(doc => recent.sources.some(s => pages.get(s.documentId)?.documentId === doc &&
      prompt.some(m => m.role === 'user' && String(m.content).includes(s.documentId))));
  const outcome: Turn = {
    calls: [], providerCalls, durationMs: performance.now() - started, status: 'succeeded',
    answer: final.text, citations, contextOk: contextOk && !result.trace.length,
    answerOk: data.expected.facts.every(f => factPattern(f).test(final.text) &&
      [...pages.values()].some(p => data.expected.citations.includes(p.documentId) && factPattern(f).test(p.snippet))),
    citationOk: !final.unknown && equal(citations, data.expected.citations),
  };
  return { prompt, outcome };
}

function score(outcome: Turn) {
  if (!outcome.contextOk) return 'lost or unauthorized context';
  if (!outcome.answerOk) return 'wrong answer or unsupported fact';
  if (!outcome.citationOk) return 'wrong citation';
  return null;
}

export async function replayConversation(data: AgentFixture, name = synthetic): Promise<Report> {
  const turns: Turn[] = [];
  const done = (failure: string | null) => ({ case: name, attempt: data.resume?.attempt ?? 0, turns, failure });
  if (data.truncated) return done('Incomplete evidence');
  const { calls, expected, resume } = data;
  if (!expected.queries.length || (expected.queries.some(q => q !== null) && !expected.facts.length)) {
    return done('Missing expectations');
  }
  if (calls.length !== expected.queries.length) {
    const at = Math.min(calls.length, expected.queries.length) + 1;
    return done(`turn 1, call ${at}, ` + (calls.length < at ? 'missing' : 'unexpected'));
  }
  if (data.priorTurns.length || data.retainedFacts.length) return done('Incomplete evidence for earlier turns');
  if (data.replies.length !== 2) return done('turn 1, expected two provider replies');
  if (new Set(calls.map(c => c.id)).size !== calls.length || calls.some(c => c.tool !== 'search_knowledge')) {
    return done('turn 1, unexpected tool or duplicate call ID');
  }
  const labels = new CiteLabels();
  const sources: AssistantMessageInfo['sources'] = [];
  const observed: Turn['calls'] = [];
  const started = performance.now();
  let providerCalls = 0;
  const offered = offlineSearch([]).tools.definitions().filter(t => t.function.name === 'search_knowledge');
  const result = await new AssistantClient({} as never).toolLoop(calls.length, [
    { role: 'system', content: data.instructions },
    { role: 'user', content: data.input },
  ], offered, async (tool, args, id) => {
    const call = calls[observed.length];
    if (!call || call.id !== id || tool !== 'search_knowledge') throw new Error('Unexpected search');
    const start = performance.now();
    const { tools, searches } = offlineSearch(call.results);
    const row = { ...call, args: invocation.shape.args.parse(args), searches, ok: false, durationMs: 0 };
    observed.push(row);
    const response = await tools.execute(tool, args, {
      principal: DEV_PRINCIPAL, workspaceId: 'offline', cite: source => labels.label(source),
    });
    row.durationMs = performance.now() - start;
    row.ok = response.ok;
    row.error = response.ok ? null : JSON.parse(response.content).error;
    row.results = response.sources.filter(isPageSource).map(s => ({
      documentId: s.documentId, title: s.title, revisionId: s.revisionId!, snippet: s.snippet!,
    }));
    sources.push(...response.sources);
    return response;
  }, {
    complete: async ({ messages }) => {
      const content = data.replies[providerCalls++];
      if (content === undefined) throw new Error('Unexpected provider call');
      if (providerCalls === 2 && !equal(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), calls.map(c => c.id))) {
        throw new Error('Missing tool output');
      }
      const toolCalls = providerCalls === 1 ? calls.map(c => ({
        id: c.id, name: c.tool, arguments: JSON.stringify(c.args),
      })) : [];
      return { content, toolCalls, cancelled: false };
    },
  });
  if (providerCalls !== 2 || result.trace.length !== calls.length || observed.length !== calls.length ||
      result.trace.some((c, i) => c.ok !== observed[i].ok)) {
    return done('turn 1, unexpected provider or tool count');
  }
  const final = finalizeCitations(result.content, labels.known());
  const cited = sources.filter(isPageSource).filter(s => final.citedLabels.has(s.cite!));
  const citations = [...new Set(cited.map(s => s.documentId))];
  const outcome: Turn = {
    calls: observed, providerCalls, durationMs: performance.now() - started, status: 'succeeded',
    answer: final.text, citations, contextOk: true,
    answerOk: expected.facts.every(f => factPattern(f).test(final.text) && observed.some(c =>
      c.results.some(p => expected.citations.includes(p.documentId) && factPattern(f).test(p.snippet)))),
    citationOk: !final.unknown && equal(citations, expected.citations) && equal(citations, data.citations),
  };
  turns.push(outcome);
  for (const [i, actual] of observed.entries()) {
    const reason = searchMismatch(calls[i], expected.queries[i], actual.searches, actual.ok, actual.error);
    if (!equal(actual.args, calls[i].args)) return done(`turn 1, call ${i + 1}, different arguments`);
    if (reason) return done(`turn 1, call ${i + 1}, ${reason}`);
    if (!equal(actual.results, calls[i].results)) return done(`turn 1, call ${i + 1}, different results`);
  }
  const firstFailure = score(outcome);
  if (firstFailure) return done('turn 1, ' + firstFailure);
  if (final.text !== data.answer) return done('turn 1, different saved answer');
  if (!resume) return done(null);

  // recentPages takes UUIDs. Map aliases once, independently of access at follow-up.
  const ids = new Map(citations.map((id, i) => [id, '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0')]));
  const pages = new Map(resume.visible.filter(p => ids.has(p.documentId)).map(p => [ids.get(p.documentId)!, p]));
  const rows: string[] = [];
  const thread = session(rows);
  const question = await thread.appendMessage('offline', 'user', data.input);
  const reply = await thread.appendMessage('offline', 'assistant', final.text, {
    citations: final.citations,
    sources: cited.map(s => ({
      documentId: ids.get(s.documentId)!,
      title: s.title, revisionId: s.revisionId, cite: s.cite,
    })),
  });
  const direct = await followUp(data, [question, reply], pages);
  const restored = await followUp(data, await session(rows).recentHistory('offline'), pages);
  restored.outcome.contextOk &&= equal(restored.prompt, direct.prompt) && equal(restored.outcome.citations, direct.outcome.citations)
    && restored.outcome.answer === direct.outcome.answer;
  turns.push(restored.outcome);
  const problem = score(restored.outcome);
  return done(problem && 'turn 2, ' + problem);
}

export function compareResults(before: Report[], after: Report[]) {
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    const a = before[i], b = after[i];
    const label = `case ${i + 1}`;
    if (!a || !b || a.case !== b.case) return label + ' missing, extra or reordered';
    if (a.attempt !== b.attempt) return label + ', different attempt';
    for (let j = 0; j < Math.max(a.turns.length, b.turns.length); j++) {
      const left = a.turns[j], right = b.turns[j];
      const at = `${label}, turn ${j + 1}`;
      if (!left || !right) return at + (left ? ' missing' : ' unexpected');
      for (let k = 0; k < Math.max(left.calls.length, right.calls.length); k++) {
        const old = left.calls[k], next = right.calls[k];
        const call = `${at}, call ${k + 1}, `;
        if (!old || !next) return call + (old ? 'missing' : 'unexpected');
        if (old.id !== next.id) return call + 'different call ID or order';
        if (Object.hasOwn(old.args, 'query') && !Object.hasOwn(next.args, 'query')) {
          return call + (old.args.query === 'retention' ? 'expected retention, query missing' : 'query missing');
        }
        for (const key of ['tool', 'args', 'searches', 'ok', 'error', 'results'] as const) {
          if (!equal(old[key], next[key])) return call + 'different ' + key;
        }
      }
      for (const key of ['providerCalls', 'contextOk', 'answer', 'citations', 'answerOk', 'citationOk', 'status'] as const) {
        if (!equal(left[key], right[key])) return at + ', different ' + key;
      }
    }
    if (a.failure || b.failure) return label + ' failed';
  }
  return null;
}

function readResults(path: string) {
  return z.array(report).min(1).parse(JSON.parse(readFileSync(path, 'utf8')));
}

async function controls(data: AgentFixture) {
  const answer = 'Search failed.';
  return [await replayConversation(data), await replayConversation({
    ...data, resume: undefined, replies: [data.replies[0], answer], answer, citations: [],
    calls: [{ ...data.calls[0], args: {}, error: 'query is required', results: [] }],
    expected: { queries: [null], citations: [], facts: [] },
  }, 'missing-query')];
}

export async function conversationCommand(options: Record<string, string | boolean | undefined>) {
  try {
    const { conversation, out, compare, 'compare-results': before } = options;
    if (typeof before === 'string') {
      if (typeof compare !== 'string' || Object.keys(options).length !== 2) throw new Error();
      const mismatch = compareResults(readResults(before), readResults(compare));
      console.log(mismatch ?? 'Conversation results match');
      return mismatch ? 1 : 0;
    }
    if (typeof conversation !== 'string' || Object.keys(options).some(k => !['conversation', 'out'].includes(k))) {
      throw new Error();
    }
    const builtIn = conversation === synthetic;
    if (!builtIn && out !== undefined) throw new Error();
    const data = builtIn ? retentionConversation() : readAgentCase(conversation);
    if (data.truncated || !data.resume) {
      console.error('Incomplete evidence');
      return 1;
    }
    const results = builtIn ? await controls(data) : [await replayConversation(data, conversation)];
    if (typeof out === 'string') writeFileSync(out, JSON.stringify(results, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    for (const row of results) {
      console.log(`Offline scripted case ${row.case}, attempt ${row.attempt}`);
      for (const [i, t] of row.turns.entries()) {
        console.log(`turn ${i + 1} ${t.status} ${t.durationMs.toFixed(1)}ms, provider calls ${t.providerCalls}, ` +
          `failed tools ${t.calls.filter(c => !c.ok).length}/${t.calls.length}, answer=${t.answerOk} citation=${t.citationOk} context=${t.contextOk}`);
        for (const [j, call] of t.calls.entries()) {
          const id = z.uuid().safeParse(call.id);
          const callId = id.success ? ' id=' + id.data : '';
          const status = call.ok ? 'ok' : 'failed';
          const error = call.error === 'query is required' ? ' (query is required)' : '';
          console.log(`call ${j + 1}${callId} search_knowledge ${status}${error}, ${call.searches.length} lookups, ${call.results.length} hits, ${call.durationMs.toFixed(1)}ms`);
        }
      }
      if (row.failure) {
        console.error(row.failure);
        return 1;
      }
    }
    return 0;
  } catch {
    // Parsing and execution errors can contain private text.
    console.error('Conversation replay refused. Check options, evidence approval and result files.');
    return 1;
  }
}

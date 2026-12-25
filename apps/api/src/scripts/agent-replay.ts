import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { AssistantReadToolsService } from '../assistant/assistant-read-tools.service.js';
import { DEV_PRINCIPAL } from '../auth/principal.js';

const page = z.strictObject({ documentId: z.string(), revisionId: z.string(), title: z.string(), snippet: z.string() });
const call = z.strictObject({
  id: z.string().min(1), tool: z.literal('search_knowledge'), args: z.record(z.string(), z.json()),
  results: z.array(page), error: z.literal('query is required').nullable(),
});
export const fixture = z.strictObject({
  resume: z.strictObject({
    attempt: z.int().nonnegative(), input: z.string().min(1), reply: z.string(), visible: z.array(page),
  }).optional(),
  version: z.literal(1), build: z.string().min(1), truncated: z.boolean(),
  input: z.string(), instructions: z.string(), priorTurns: z.array(z.string()), retainedFacts: z.array(z.string()),
  scope: z.string(), schemas: z.array(z.json()), replies: z.array(z.string()),
  calls: z.array(call), answer: z.string(), citations: z.array(z.string()),
  expected: z.strictObject({
    queries: z.array(z.string().min(1).nullable()), facts: z.array(z.string().min(1)), citations: z.array(z.string()),
  }),
});
export type AgentFixture = z.infer<typeof fixture>;

export const retentionCase: AgentFixture = {
  version: 1, build: 'synthetic', truncated: false, input: 'How long do we keep backups?',
  instructions: 'Answer from the cited page.', scope: 'synthetic', priorTurns: [], retainedFacts: [],
  schemas: [{ name: 'search_knowledge', required: ['query'] }], replies: ['Search for retention', '7 days'],
  calls: [{
    id: '1', tool: 'search_knowledge', args: { query: 'retention' }, error: null,
    results: [{ documentId: 'D1', revisionId: 'R1', title: 'Backups', snippet: '7 days' }],
  }],
  answer: '7 days', citations: ['D1'], expected: { queries: ['retention'], facts: ['7 days'], citations: ['D1'] },
};

const approval = z.strictObject({
  workspaceId: z.uuid(), runId: z.uuid(), reviewer: z.uuid(), sanitized: z.literal(true),
  capturedAt: z.iso.datetime(), expiresAt: z.iso.datetime(), sha256: z.hash('sha256'),
});

/** One local operator account. Approval pins the exact sanitized bytes and expires in at most 30 days.
 * Only the built-in synthetic case bypasses this gate. No arbitrary paths, symlinks or shared files. */
export function readAgentCase(key: string, root = join(homedir(), '.knowledge-agent-replay')): AgentFixture {
  if (key === 'retention') return structuredClone(retentionCase);
  const [workspaceId, runId] = z.tuple([z.uuid(), z.uuid()]).parse(key.split('/'));
  const { uid } = userInfo();
  function access<T>(path: string, use: (fd: number) => T, flags = constants.O_RDONLY) {
    const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (stat.uid !== uid || (stat.mode & 0o077) || !(path === root ? stat.isDirectory() : stat.isFile())) {
        throw new Error('Private operator access required');
      }
      return use(fd);
    } finally {
      closeSync(fd);
    }
  }
  access(root, () => undefined);
  const base = join(root, workspaceId + '-' + runId);
  const record = (action: string) => access(join(root, 'access.jsonl'), fd =>
    appendFileSync(fd, JSON.stringify({ at: new Date().toISOString(), uid, workspaceId, runId, action }) + '\n'),
    constants.O_APPEND | constants.O_WRONLY);
  record('requested');
  const permit = approval.parse(JSON.parse(access(base + '.approval.json', fd => readFileSync(fd, 'utf8'))));
  const start = Date.parse(permit.capturedAt);
  const end = Date.parse(permit.expiresAt);
  if (permit.workspaceId !== workspaceId || permit.runId !== runId || start > Date.now() ||
      end <= Date.now() || end - start > 30 * 86_400_000) throw new Error('Missing or expired run approval');
  const bytes = access(base + '.json', fd => readFileSync(fd));
  if (createHash('sha256').update(bytes).digest('hex') !== permit.sha256) throw new Error('Unapproved snapshot');
  const data = fixture.parse(JSON.parse(bytes.toString('utf8')));
  record('accepted');
  return data;
}

export function offlineSearch(results: AgentFixture['calls'][number]['results']) {
  const searches: string[] = [];
  const tools = new AssistantReadToolsService(
    { requireRole: async () => undefined } as never, {} as never,
    { search: async (request: { query: string }) => {
      searches.push(request.query);
      return { results };
    } } as never,
    { breadcrumbsFor: async () => new Map() } as never, {} as never,
    { scopeFor: async () => ({}) } as never, {} as never, {} as never, {} as never, {} as never,
  );
  return { tools, searches };
}

export function searchMismatch(call: AgentFixture['calls'][number], expected: string | null,
  searches: string[], ok: boolean, error: unknown) {
  if (expected === null) {
    if (ok || searches.length || call.results.length || !call.error || error !== call.error) return 'validation mismatch';
  } else {
    if (!Object.hasOwn(call.args, 'query')) return 'query missing';
    if (call.args.query !== expected || !isDeepStrictEqual(searches, [expected]) || !ok || call.error) return 'query or retrieval mismatch';
  }
  return null;
}

export function factPattern(fact: string) {
  // A reference value like "7 days" must not match "17 days".
  const literal = fact.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![\\p{L}\\p{N}])' + literal + '(?![\\p{L}\\p{N}])', 'u');
}

/** Fixed replies and saved search hits only. There is no provider, write dispatcher, DB or HTTP client here. */
export async function replayAgentCase(data: AgentFixture, baseline?: AgentFixture): Promise<string | null> {
  if (data.truncated || baseline?.truncated) return 'Incomplete evidence';
  if (baseline) {
    for (const key of ['input', 'instructions', 'scope', 'schemas', 'priorTurns', 'expected'] as const) {
      if (!isDeepStrictEqual(data[key], baseline[key])) return `Different ${key}`;
    }
  }
  for (const [i, expected] of data.expected.queries.entries()) {
    const actual = data.calls[i];
    const label = `Call ${i + 1}`;
    if (!actual) return label + ' missing';
    const previous = baseline?.calls[i];
    if (baseline && !previous) return label + ' unexpected';
    const { tools, searches } = offlineSearch(actual.results);
    const result = await tools.execute('search_knowledge', actual.args, { principal: DEV_PRINCIPAL, workspaceId: 'offline' });
    const error = result.ok ? null : JSON.parse(result.content).error;
    const problem = searchMismatch(actual, expected, searches, result.ok, error);
    if (problem) return label + ' ' + problem;
    if (previous) {
      for (const key of ['tool', 'args', 'results', 'error'] as const) {
        if (!isDeepStrictEqual(actual[key], previous[key])) return label + ' different ' + key;
      }
    }
  }
  if (data.calls.length !== data.expected.queries.length || (baseline && baseline.calls.length !== data.calls.length)) return 'Unexpected calls';
  if (!data.calls.length || (!data.expected.facts.length && data.expected.queries.some(q => q !== null))) return 'Missing expectations';
  const pages = data.calls.flatMap(c => c.results);
  if (!isDeepStrictEqual(data.citations, data.expected.citations) ||
      data.citations.some(id => !pages.some(p => p.documentId === id))) return 'Wrong citation';
  for (const fact of data.expected.facts) {
    const match = factPattern(fact);
    if (!match.test(data.answer) || !pages.some(p => data.citations.includes(p.documentId) && match.test(p.snippet))) {
      return 'Wrong answer or unsupported fact';
    }
  }
  if (baseline) {
    for (const key of ['retainedFacts', 'replies', 'answer', 'citations'] as const) {
      if (!isDeepStrictEqual(data[key], baseline[key])) return 'Different ' + key;
    }
  }
  return null;
}

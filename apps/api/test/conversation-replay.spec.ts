import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssistantThreadsService } from '../src/assistant/assistant-threads.service.js';
import { AssistantClient } from '../src/assistant/assistant.client.js';
import { compareResults, conversationCommand, replayConversation, retentionConversation } from '../src/scripts/conversation-replay.js';

afterEach(() => vi.restoreAllMocks());

describe('offline conversation replay (#1856)', () => {
  it('uses one real validated search, then restores the fact and a fresh source without raw tool messages', async () => {
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    const loop = vi.spyOn(AssistantClient.prototype, 'toolLoop');
    const data = retentionConversation();
    data.calls[0].results[0].snippet += ' RAW_SEARCH_ONLY';
    const first = await replayConversation(data);
    expect(first.failure).toBeNull();
    expect(first.turns[0]).toMatchObject({ providerCalls: 2, calls: [{ searches: ['retention'], ok: true, results: [{ documentId: 'D1' }] }] });
    expect(first.turns[1]).toMatchObject({ providerCalls: 1, calls: [], contextOk: true, citations: ['D1'] });
    const [, direct, restored] = loop.mock.calls.map(args => args[1]);
    expect(restored).toEqual(direct);
    expect(restored.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(restored[2].content).toContain('7 days');
    expect(restored[3].content).toContain('recent_document');
    expect(restored[3].content).toContain(data.resume!.input);
    expect(JSON.stringify(restored)).not.toMatch(/search_knowledge|breadcrumb|tool_calls|RAW_SEARCH_ONLY/);
    expect(compareResults([first], [await replayConversation(data)])).toBeNull();
    expect(network).not.toHaveBeenCalled();
  });

  it('rejects missing, extra, reordered and unoffered tools, provider drift and partial evidence', async () => {
    const data = retentionConversation();
    const extra = { ...data.calls[0], id: '2', args: { query: 'second' } };
    expect((await replayConversation({ ...data, calls: [] })).failure).toMatch(/call 1, missing/);
    expect((await replayConversation({ ...data, calls: [...data.calls, extra] })).failure).toMatch(/call 2, unexpected/);
    expect((await replayConversation({ ...data, calls: [extra, ...data.calls],
      expected: { ...data.expected, queries: ['retention', 'second'] } })).failure).toMatch(/call 1, query/);
    expect((await replayConversation({ ...data, calls: [{ ...extra, tool: 'propose_update' as never }] })).failure).toMatch(/unexpected tool/);
    expect((await replayConversation({ ...data, replies: [...data.replies, 'extra'] })).failure).toMatch(/provider/);
    expect((await replayConversation({ ...data, truncated: true })).failure).toMatch(/Incomplete/);
    data.calls[0].args = {};
    const broken = await replayConversation(data);
    expect(broken.failure).toBe('turn 1, call 1, query missing');
    expect(broken.turns[0]).toMatchObject({ status: 'succeeded', calls: [{ ok: false, error: 'query is required', searches: [] }] });
  });

  it('distinguishes incorrect prose from a wrong source after successful provider calls', async () => {
    const data = retentionConversation();
    data.replies[1] = '30 days [S1]';
    const wrong = await replayConversation(data);
    expect(wrong.turns[0]).toMatchObject({ status: 'succeeded', answerOk: false, citationOk: true });
    expect(wrong.failure).toMatch(/turn 1, wrong answer/);
    data.replies[1] = data.answer;
    data.resume!.reply = '17 days [S1]';
    expect((await replayConversation(data)).failure).toMatch(/turn 2, wrong answer/);
    data.resume!.reply = '7 days [S2]';
    const badSource = await replayConversation(data);
    expect(badSource.turns[1]).toMatchObject({ answerOk: true, citationOk: false });
    expect(badSource.failure).toMatch(/turn 2, wrong citation/);
    data.calls[0].results.push({ ...data.calls[0].results[0], documentId: 'D2' });
    data.replies[1] = '7 days [S2]';
    const wrongPage = await replayConversation(data);
    expect(wrongPage.turns[0]).toMatchObject({ answerOk: true, citationOk: false, citations: ['D2'] });
    expect(wrongPage.failure).toMatch(/turn 1, wrong citation/);
  });

  it('withholds revoked material and detects lost history even if the script repeats the right answer', async () => {
    const loop = vi.spyOn(AssistantClient.prototype, 'toolLoop');
    const data = retentionConversation();
    data.resume!.visible = [];
    expect((await replayConversation(data)).failure).toMatch(/turn 2, lost or unauthorized context/);
    expect(JSON.stringify(loop.mock.calls.at(-1)![1])).not.toMatch(/7 days|recent_document|Backups/);
    vi.spyOn(AssistantThreadsService.prototype, 'recentHistory').mockResolvedValueOnce([]);
    expect((await replayConversation(retentionConversation())).failure).toMatch(/turn 2, lost/);
  });

  it('compares in call order, reports the earliest mismatch and ignores wall time', async () => {
    const base = await replayConversation(retentionConversation());
    const changed = structuredClone(base);
    const calls = changed.turns[0].calls;
    const call = calls[0];
    calls.pop();
    expect(compareResults([base], [changed])).toMatch(/call 1, missing/);
    calls.push(call, { ...call, id: '2' });
    expect(compareResults([base], [changed])).toMatch(/call 2, unexpected/);
    const ordered = structuredClone(changed);
    calls.reverse();
    expect(compareResults([ordered], [changed])).toMatch(/call 1, different call ID or order/);
    changed.turns[1].answer = '30 days';
    calls.reverse();
    expect(compareResults([ordered], [changed])).toMatch(/turn 2, different answer/);
    call.args = {};
    expect(compareResults([ordered], [changed])).toBe('case 1, turn 1, call 1, expected retention, query missing');
  });

  it('saves synthetic controls only, refuses overwrites and exits nonzero without echoing private input', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conversation-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const out = join(dir, 'a.json'), compare = join(dir, 'b.json');
      const conversation = 'retention-resume.json';
      expect(await conversationCommand({ conversation, out })).toBe(0);
      expect(await conversationCommand({ conversation, out })).toBe(1);
      expect(await conversationCommand({ conversation, generate: true })).toBe(1);
      expect(await conversationCommand({ conversation: 'PRIVATE', out: compare })).toBe(1);
      expect(await conversationCommand({ conversation: 'PRIVATE' })).toBe(1);
      expect(await conversationCommand({ conversation, out: compare })).toBe(0);
      const options = { 'compare-results': out, compare };
      expect(await conversationCommand(options)).toBe(0);
      const saved = JSON.parse(readFileSync(out, 'utf8'));
      expect(saved[1].turns[0]).toMatchObject({ providerCalls: 2, calls: [{ ok: false, searches: [], error: 'query is required' }] });
      saved[0].turns[0].calls[0].args = { secret: 'PRIVATE' };
      writeFileSync(compare, JSON.stringify(saved));
      expect(await conversationCommand(options)).toBe(1);
      expect(log).toHaveBeenLastCalledWith('case 1, turn 1, call 1, expected retention, query missing');
      expect(JSON.stringify([log.mock.calls, error.mock.calls])).not.toContain('PRIVATE');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import type { AgentActivityEvent } from '@knowledge/contracts/observability';
import { readAgentCase, replayAgentCase, retentionCase } from '../src/scripts/agent-replay.js';
import { agentReport } from '../src/scripts/agent-report.js';
import { expireAgentDiagnostics } from '../src/observability/ops-retention.sweeper.js';

describe('agent evidence (#1880)', () => {
  it('joins a failed tool to a successful run across files, reports missing outcomes and retries', () => {
    const events = [
      { phase: 'succeeded', calls: 3, failures: 1 }, { phase: 'claimed' },
      { phase: 'model-start', callId: '1' }, { phase: 'model', callId: '1', ok: true },
      { phase: 'tool-start', callId: '2' }, { phase: 'tool', callId: '2', ok: false },
      { phase: 'model-start', callId: '3' }, { phase: 'model', callId: '3', ok: true },
      { phase: 'claimed', attempt: 0 }, { phase: 'tool-start', attempt: 0, callId: '2' },
      { phase: 'requeued', attempt: 0 }, { phase: 'truncated' },
    ].map(e => ({ workspaceId: 'ws', runId: 'run', attempt: 1, ...e })) as AgentActivityEvent[];
    expect(agentReport(events)).toEqual([
      'agent tools failed     1/1', 'successful runs with failed tools  1/1',
      'attempts 2  retries 1  incomplete 1  truncated histories 1',
    ]);
  });

  it('exercises the real search validator and scores the fact, source, argument and result independently', async () => {
    const data = readAgentCase('retention');
    expect(await replayAgentCase(data)).toBeNull();
    expect(await replayAgentCase({ ...data, build: 'next' }, retentionCase)).toBeNull();
    expect(await replayAgentCase({ ...data, truncated: true })).toMatch(/Incomplete/);
    expect(await replayAgentCase({ ...data, answer: '30 days' })).toMatch(/Wrong answer/);
    expect(await replayAgentCase({ ...data, answer: '17 days' })).toMatch(/Wrong answer/);
    expect(await replayAgentCase({ ...data, answer: 'We keep backups for 7 days.' })).toBeNull();
    expect(await replayAgentCase({ ...data, citations: ['D2'] })).toMatch(/Wrong citation/);
    data.calls[0].results[0].snippet = '30 days';
    expect(await replayAgentCase(data, retentionCase)).toBe('Call 1 different results');
    data.calls[0].args = {};
    expect(await replayAgentCase(data, retentionCase)).toBe('Call 1 query missing');
    data.calls[0].results = [];
    data.calls[0].error = 'query is required';
    data.expected = { queries: [null], citations: [], facts: [] };
    data.citations = [];
    expect(await replayAgentCase(data)).toBeNull();
  });

  it('requires a private reviewed snapshot, fails closed after changes or expiry and audits without text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-replay-'));
    try {
      const workspaceId = randomUUID();
      const runId = randomUUID();
      const base = join(dir, workspaceId + '-' + runId);
      const load = () => readAgentCase(workspaceId + '/' + runId, dir);
      const bytes = JSON.stringify({ ...retentionCase, input: 'SENTINEL' });
      const grant = { workspaceId, runId, reviewer: randomUUID(), sanitized: true, capturedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(), sha256: createHash('sha256').update(bytes).digest('hex') };
      const save = () => writeFileSync(base + '.approval.json', JSON.stringify(grant), { mode: 0o600 });
      writeFileSync(base + '.json', bytes, { mode: 0o600 });
      save();
      expect(load).toThrow();
      const audit = join(dir, 'access.jsonl');
      writeFileSync(audit, '', { mode: 0o600 });
      expect(load().input).toBe('SENTINEL');
      chmodSync(base + '.json', 0o644);
      expect(load).toThrow(/Private/);
      chmodSync(base + '.json', 0o600);
      writeFileSync(base + '.json', bytes + ' ');
      expect(load).toThrow(/Unapproved/);
      grant.expiresAt = new Date(0).toISOString();
      save();
      expect(load).toThrow(/expired/);
      const log = readFileSync(audit, 'utf8');
      expect(log).toContain(runId);
      expect(log).toContain('accepted');
      expect(log).not.toContain('SENTINEL');
      const old = join(dir, 'ops-agent-worker-2026-01-01.jsonl');
      const keep = join(dir, 'ops-worker-2026-01-01.jsonl');
      writeFileSync(old, '');
      writeFileSync(keep, '');
      await expireAgentDiagnostics(dir, Date.parse('2026-02-01'));
      expect(existsSync(old)).toBe(false);
      expect(existsSync(keep)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

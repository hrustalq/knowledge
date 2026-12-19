import { describe, expect, it } from 'vitest';
import { mayReadRun, privateRunWhere, runFrameAddress } from '../src/ai/run-privacy.js';
import type { Principal } from '../src/auth/principal.js';

/**
 * #1089: a memo's analysis is its uploader's. #1439: a note's audit is its
 * owner's **and nobody else's** — the `note:` prefix is the one private prefix
 * a platform admin's exemption does not reach, because a note run holds page
 * quotes from workspaces the admin may not be a member of. The filter and the
 * row check say the same thing.
 */
const person = (userId: string, over: Partial<Principal> = {}): Principal =>
  ({ userId, email: null, displayName: userId, avatarUrl: null, mode: 'session', isAdmin: false, locale: 'en', ...over }) as Principal;

/** `privateRunWhere` evaluated over one row, for the shapes it can produce. */
function matches(where: ReturnType<typeof privateRunWhere>, row: { subjectKey: string | null; createdBy: string }): boolean {
  if (!where.OR) return true;
  return where.OR.some((clause) => {
    if ('subjectKey' in clause && clause.subjectKey === null) return row.subjectKey === null;
    if ('createdBy' in clause) return row.createdBy === clause.createdBy;
    const nots = 'AND' in clause ? (clause.AND as Array<{ NOT: unknown }>) : [clause as { NOT: unknown }];
    const prefixes = nots.map((n) => (n.NOT as { subjectKey: { startsWith: string } }).subjectKey.startsWith);
    return row.subjectKey !== null && prefixes.every((prefix) => !row.subjectKey!.startsWith(prefix));
  });
}

const ROWS = [
  { subjectKey: 'memo:m1', createdBy: 'alice' },
  { subjectKey: 'path:docs/a.md', createdBy: 'alice' },
  { subjectKey: null, createdBy: 'alice' },
  // A drift check over a repository of a restricted project: its owner's.
  { subjectKey: 'restricted:p1', createdBy: 'alice' },
  // A note-auditor pass: its owner's, never an admin's (#1439).
  { subjectKey: 'note:n1', createdBy: 'alice' },
];

describe('run privacy (#1089, #1439)', () => {
  it.each([
    ['the owner', person('alice'), [true, true, true, true, true]],
    ['another member', person('bob'), [false, true, true, false, false]],
    // The admin exemption covers a memo and a restricted project — and stops
    // at a note, whose run quotes pages the admin is not entitled to.
    ['a platform admin', person('root', { isAdmin: true }), [true, true, true, true, false]],
    ['the dev principal', person('dev', { mode: 'dev' }), [true, true, true, true, true]],
  ])('%s', (_who, principal, expected) => {
    expect(ROWS.map((row) => mayReadRun(row, principal))).toEqual(expected);
    expect(ROWS.map((row) => matches(privateRunWhere(principal), row))).toEqual(expected);
  });
});

describe('a note run is owner-or-dev, never an admin’s (#1439)', () => {
  const admin = person('root', { isAdmin: true });
  const noteRun = { subjectKey: 'note:n1', createdBy: 'alice' };

  it('refuses an admin a note run that is not theirs, in the row check and in the Prisma filter', () => {
    expect(mayReadRun(noteRun, admin)).toBe(false);
    expect(matches(privateRunWhere(admin), noteRun)).toBe(false);
  });

  it('lets the owner and the dev principal read it', () => {
    expect(mayReadRun(noteRun, person('alice'))).toBe(true);
    expect(matches(privateRunWhere(person('alice')), noteRun)).toBe(true);
    expect(mayReadRun(noteRun, person('dev', { mode: 'dev' }))).toBe(true);
    expect(matches(privateRunWhere(person('dev', { mode: 'dev' })), noteRun)).toBe(true);
  });

  it('lets the admin read their own note run, and still reads a memo the old way', () => {
    expect(mayReadRun({ subjectKey: 'note:m9', createdBy: 'root' }, admin)).toBe(true);
    expect(mayReadRun({ subjectKey: 'memo:m1', createdBy: 'alice' }, admin)).toBe(true);
    expect(matches(privateRunWhere(admin), { subjectKey: 'memo:m1', createdBy: 'alice' })).toBe(true);
    // The exclusion the admin carries is the note prefix alone, so a memo's
    // filter shape never names it.
    expect(JSON.stringify(privateRunWhere(admin))).not.toContain('memo:');
  });
});

describe('run frames (#1140)', () => {
  it('addresses a private run’s frame to its creator and broadcasts the rest', () => {
    expect(ROWS.map(runFrameAddress)).toEqual([{ userId: 'alice' }, {}, {}, { userId: 'alice' }, { userId: 'alice' }]);
  });

  it('addresses a note run’s frame to its creator for everyone, admin included', () => {
    expect(runFrameAddress({ subjectKey: 'note:n1', createdBy: 'alice' })).toEqual({ userId: 'alice' });
  });
});

describe('viewer activity (#1880)', async () => {
  const { AgentRunsService } = await import('../src/ai/ai-agents.service.js');
  const secret = 'SENTINEL https://private.example';
  const date = new Date();
  const raw = {
    id: 'run', createdBy: 'alice', workspaceId: 'ws', agentKey: 'curator', status: 'succeeded', createdAt: date,
    trigger: 'manual', subjectKey: 'note:private', input: { note: secret, payload: secret }, error: secret, stage: secret,
    warnings: [secret], summary: secret, model: secret, attempt: 1,
    findings: [{ title: secret, documentIds: ['hidden'] }, { title: 'OK', documentIds: ['visible'] }],
  };
  const evidence = {
    id: 201n, kind: 'tool', attempt: 1, callId: 'local', name: secret, args: secret, output: secret,
    sources: [{ documentId: 'hidden', title: secret }], ok: false, createdAt: date, durationMs: 42,
  };
  const prisma = {
    agentRun: { findUnique: async () => raw, findMany: async ({ where }) => matches(where, raw) ? [raw] : [],
      groupBy: async ({ where }) => matches(where, raw) ? [{ status: 'succeeded', _count: { _all: 1 } }] : [] },
    document: { findMany: async () => [{ id: 'visible' }] },
    agentRunStep: { findMany: async () => [evidence] },
    aiUsage: { groupBy: async () => [] },
  };
  const svc = new AgentRunsService(prisma as never, { resolve: async () => null, list: async () => [] } as never,
    {} as never, {} as never, {} as never, { scopeFor: async () => ({ denied: new Set(['hidden']) }) } as never);

  it('omits sensitive text on list, detail and later steps while preserving stored evidence and original indexes', async () => {
    const owner = person('alice');
    const list = await svc.list('ws', {}, owner);
    const detail = await svc.get('ws', 'run', owner);
    const findings = await svc.get('ws', 'run', owner, true);
    const steps = await svc.steps('ws', 'run', owner, '200');
    expect(JSON.stringify({ list, detail, findings, steps })).not.toContain('SENTINEL');
    expect(detail).toMatchObject({ attempt: 1, warningCount: 1, subjectKey: null, stage: null, findings: [] });
    expect(findings.findings).toEqual([{ runIndex: 1, title: 'OK', documentIds: ['visible'] }]);
    expect(steps.steps[0]).toMatchObject({ id: '201', name: null, ok: false, durationMs: 42, callId: 'local' });
    expect(evidence.output).toBe(secret);
    expect(raw.input.note).toBe(secret);
  });

  it('withholds note runs from other admins even with findings requested and a steps cursor', async () => {
    const admin = person('root', { isAdmin: true });
    expect(await svc.list('ws', { findings: true }, admin)).toMatchObject({ runs: [], counts: { succeeded: 0 } });
    await expect(svc.get('ws', 'run', admin, true)).rejects.toMatchObject({ status: 404 });
    await expect(svc.steps('ws', 'run', admin, '200')).rejects.toMatchObject({ status: 404 });
    await expect(svc.get('different', 'run', person('alice'))).rejects.toMatchObject({ status: 404 });
  });
});

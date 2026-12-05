import { describe, expect, it, vi } from 'vitest';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Principal } from '../src/auth/principal.js';
import { NOTE_AUDIT_TOOL_NAME, noteAuditPrompt } from '../src/agents/note-audit.js';
import { NoteAccessService } from '../src/notes/note-access.service.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { NotesProcessor } from '../src/notes/notes.processor.js';
import { NotesService } from '../src/notes/notes.service.js';
import { AUDIT_LEASE_MS } from '../src/notes/notes.constants.js';

/**
 * The audit's triggers and its passes (#1438, docs/features/88 § Auth
 * `re-audit` and § Cross-workspace audit): who may start one, what a second
 * request inside the lease gets, and what the settle and the processor's audit
 * branch actually write. Built by hand, the `notes.spec.ts` way — no Nest, no
 * Redis, no model.
 */

const session = { userId: 'u1', locale: 'en', savedLocale: 'ru', mode: 'session', isAdmin: false } as Principal;
const pinned = { ...session, apiKey: { id: 'k', scope: 'write', workspaceId: 'w1' } } as Principal;

const READY = {
  id: 'n1',
  ownerId: 'u1',
  workspaceId: 'ws1',
  projectId: null,
  occurredAt: null,
  title: 'Walk to the office',
  source: 'manual',
  externalId: null,
  status: 'ready',
  stage: null,
  error: null,
  transcript: [{ i: 0, start: 0, end: 2, text: 'the deploy migrates first' }],
  language: 'en',
  summary: null,
  auditScope: null,
  auditClaimedAt: null,
  auditedAt: null,
  auditSkipped: null,
  locale: 'en',
  audioKey: null,
  audioPurgedAt: null,
  contentType: null,
  sizeBytes: 0,
  durationSeconds: null,
  createdAt: new Date('2026-11-29T10:00:00.000Z'),
  updatedAt: new Date('2026-11-29T10:00:00.000Z'),
};

const at = new Date('2026-11-29T12:00:00.000Z');

/* -------------------------------------------------------------------------- */
/* The route                                                                   */
/* -------------------------------------------------------------------------- */

/** `NotesService` with only the reads `reaudit()` makes, the `notes.spec.ts` shape. */
function route() {
  // Every write records whether it ran inside the transaction, and the commit
  // and the enqueue record their own place: “one transaction, then enqueue” is
  // then a fact the spec can read, not one the comment claims.
  const events: string[] = [];
  let inTx = 0;
  const prisma = {
    note: {
      findFirst: vi.fn(async (_args: unknown): Promise<typeof READY | null> => null),
      updateMany: vi.fn(async (_args: unknown) => {
        events.push(inTx > 0 ? 'lease@tx' : 'lease');
        return { count: 1 };
      }),
    },
    noteJob: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        events.push(inTx > 0 ? 'create@tx' : 'create');
        return { id: 'job-1', ...data };
      }),
    },
    noteSettings: { findUnique: vi.fn(async () => null) },
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => {
    inTx += 1;
    try {
      const result = await fn(prisma);
      // Only a returned callback commits; a throw rolls back, as Prisma does.
      events.push('commit');
      return result;
    } catch (error) {
      events.push('rollback');
      throw error;
    } finally {
      inTx -= 1;
    }
  });
  const config = {
    get: (key: string) =>
      ({ NOTES_ENABLED: true, MEMO_MAX_BYTES: 1_000, MEMO_MAX_MINUTES: 1, WEB_BASE_URL: 'https://kb.test' })[key],
  };
  const producer = {
    enqueue: vi.fn(async (_jobId: string, _noteId: string, _type?: string) => {
      events.push('enqueue');
    }),
  };
  const notes = new NotesService(
    prisma as never,
    new NoteAccessService(prisma as never),
    new NoteSettingsService(prisma as never, config as never),
    { requireRole: vi.fn(async () => undefined) } as never,
    { scopeFor: vi.fn(async () => ({ bypass: true, guest: false, denied: new Set() })) } as never,
    {} as never,
    producer as never,
    config as never,
    // This spec only drives the re-audit route: it never indexes a note.
    {} as never,
  );
  return { prisma, producer, notes, events };
}

describe('POST /v1/notes/:id/re-audit — the route', () => {
  it('queues one audit job with the lease, in one transaction, and enqueues after the commit', async () => {
    const { prisma, producer, notes, events } = route();
    prisma.note.findFirst.mockResolvedValue(READY);

    const result = await notes.reaudit(session, 'n1');

    // Both writes happened inside the transaction, and the enqueue only after
    // its commit — the order is recorded, not assumed from call order.
    expect(events).toEqual(['lease@tx', 'create@tx', 'commit', 'enqueue']);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // The lease and the job are one write set, so a 200 always has a job a relay can find.
    const lease = prisma.note.updateMany.mock.calls[0]![0] as { where: Record<string, unknown>; data: Record<string, unknown> };
    expect(lease.data.auditClaimedAt).toBeInstanceOf(Date);
    expect(lease.where).toMatchObject({ id: 'n1' });
    expect(lease.where.OR).toEqual([
      { auditClaimedAt: null },
      { auditClaimedAt: { lt: expect.any(Date) } },
    ]);
    expect(prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(prisma.noteJob.create).toHaveBeenCalledWith({ data: { noteId: 'n1', type: 'audit' } });
    expect(producer.enqueue).toHaveBeenCalledTimes(1);
    expect(producer.enqueue).toHaveBeenCalledWith('job-1', 'n1', 'audit');
    // Nothing on the wire changes: the note as it was, and no audit block.
    expect(result.note).toMatchObject({ noteId: 'n1', status: 'ready' });
    expect(result.note).not.toHaveProperty('audit');
  });

  it('refuses a pinned key with a 403 apiKeyWorkspace before the note is read', async () => {
    const { prisma, producer, notes } = route();
    prisma.note.findFirst.mockResolvedValue(READY);

    const refused = (await notes.reaudit(pinned, 'n1').catch((error: unknown) => error)) as ForbiddenException;

    expect(refused).toBeInstanceOf(ForbiddenException);
    expect(refused.getStatus()).toBe(403);
    expect(refused.message).toBe('error.auth.apiKeyWorkspace');
    // A re-audit reads every workspace, so a pinned key would read W2 through W's job.
    expect(prisma.note.findFirst).not.toHaveBeenCalled();
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
    expect(producer.enqueue).not.toHaveBeenCalled();
  });

  it('answers another owner (or an unknown id) with the bare 404 and writes nothing', async () => {
    const { prisma, producer, notes } = route();

    const refused = (await notes.reaudit({ ...session, userId: 'u2' } as Principal, 'n1').catch(
      (error: unknown) => error,
    )) as NotFoundException;

    expect(refused).toBeInstanceOf(NotFoundException);
    expect(refused.getStatus()).toBe(404);
    // The same 404 a stranger already gets: no message that names the note.
    expect(refused.message).toBe('Not Found');
    expect(prisma.note.findFirst).toHaveBeenCalledWith({ where: { id: 'n1', ownerId: 'u2' } });
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
    expect(producer.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ['a draft', 'draft'],
    ['a note still transcribing', 'transcribing'],
    ['a failed note', 'failed'],
  ])('refuses %s with a 409 notAuditable and writes nothing', async (_label, status) => {
    const { prisma, producer, notes } = route();
    prisma.note.findFirst.mockResolvedValue({ ...READY, status });

    const refused = (await notes.reaudit(session, 'n1').catch((error: unknown) => error)) as ConflictException;

    expect(refused).toBeInstanceOf(ConflictException);
    expect(refused.getStatus()).toBe(409);
    expect(refused.message).toBe('error.note.notAuditable');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(producer.enqueue).not.toHaveBeenCalled();
  });

  it('answers a second request inside the lease with a 409 auditRunning, and queues nothing', async () => {
    const { prisma, producer, notes } = route();
    prisma.note.findFirst.mockResolvedValue({ ...READY, auditClaimedAt: at });
    prisma.note.updateMany.mockResolvedValue({ count: 0 });

    const refused = (await notes.reaudit(session, 'n1').catch((error: unknown) => error)) as ConflictException;

    expect(refused).toBeInstanceOf(ConflictException);
    expect(refused.getStatus()).toBe(409);
    expect(refused.message).toBe('error.note.auditRunning');
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
    expect(producer.enqueue).not.toHaveBeenCalled();
  });

  it('enqueues nothing when the transaction itself fails', async () => {
    const { prisma, producer, notes, events } = route();
    prisma.note.findFirst.mockResolvedValue(READY);
    prisma.$transaction.mockRejectedValueOnce(new Error('deadlock'));

    await expect(notes.reaudit(session, 'n1')).rejects.toThrow('deadlock');

    // A rolled-back claim has no job, so nothing may be queued for it.
    expect(events).toEqual([]);
    expect(producer.enqueue).not.toHaveBeenCalled();
  });

  it('retakes a lease older than AUDIT_LEASE_MS: a dead worker must not freeze a note', async () => {
    const { prisma, producer, notes } = route();
    prisma.note.findFirst.mockResolvedValue({ ...READY, auditClaimedAt: new Date(Date.now() - AUDIT_LEASE_MS - 1_000) });

    await notes.reaudit(session, 'n1');

    const lease = prisma.note.updateMany.mock.calls[0]![0] as {
      where: { OR: Array<{ auditClaimedAt: { lt: Date } | null }> };
    };
    const stale = lease.where.OR[1]!.auditClaimedAt!.lt;
    // The cutoff sits at the lease window: an older one would retake a live
    // lease, a much newer one would refuse a dead lease for longer than it says.
    expect(Date.now() - stale.getTime()).toBeGreaterThanOrEqual(AUDIT_LEASE_MS - 1_000);
    expect(Date.now() - stale.getTime()).toBeLessThan(AUDIT_LEASE_MS + 5_000);
    expect(producer.enqueue).toHaveBeenCalledWith('job-1', 'n1', 'audit');
  });
});

/* -------------------------------------------------------------------------- */
/* The re-audit's `none` refusal (#1448)                                       */
/* -------------------------------------------------------------------------- */

describe('POST /v1/notes/:id/re-audit — an audit scope of none is refused (#1448)', () => {
  /** The route harness, with a note carrying the given raw audit scope. */
  async function refuseWith(scope: unknown) {
    const { prisma, producer, notes } = route();
    prisma.note.findFirst.mockResolvedValue({ ...READY, auditScope: scope });
    const error = (await notes.reaudit(session, 'n1').catch((caught: unknown) => caught)) as ConflictException;
    return { error, prisma, producer, notes };
  }

  it.each([
    ['none', { mode: 'none' }],
    // Fail-closed: a mode nobody can parse reads as none, never as all.
    ['a bogus mode', { mode: 'bogus' }],
    ['a projects scope with no ids', { mode: 'projects', projectIds: [] }],
    ['a projects scope whose ids are not strings', { mode: 'projects', projectIds: [7] }],
    ['a scope that is not an object', 'none'],
  ])('refuses %s with a 409 auditDisabled, and queues nothing', async (_label, scope) => {
    const { error, prisma, producer } = await refuseWith(scope);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getStatus()).toBe(409);
    expect(error.message).toBe('error.note.auditDisabled');
    // The refusal precedes the claim: no lease, no job, no enqueue — the
    // shipped route used to queue a `planned: 0` pass and answer 200.
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
    expect(producer.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ['all', { mode: 'all' }],
    ['projects', { mode: 'projects', projectIds: ['11111111-1111-4111-8111-111111111111'] }],
    ['an absent scope (null reads as all)', null],
  ])('still queues a pass for %s', async (_label, scope) => {
    const { prisma, producer, notes } = route();
    prisma.note.findFirst.mockResolvedValue({ ...READY, auditScope: scope });

    await notes.reaudit(session, 'n1');

    expect(prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(producer.enqueue).toHaveBeenCalledWith('job-1', 'n1', 'audit');
  });

  it("a stranger's note with a none scope is the bare 404, never a 409 that confirms it exists", async () => {
    const { prisma, producer, notes } = route();
    // The fake applies the owner predicate: the row exists for u1 only.
    prisma.note.findFirst.mockImplementation(async (args: unknown) => {
      const where = (args as { where: { ownerId: string } }).where;
      return where.ownerId === 'u1' ? { ...READY, auditScope: { mode: 'none' } } : null;
    });

    const refused = (await notes.reaudit({ ...session, userId: 'u2' } as Principal, 'n1').catch(
      (error: unknown) => error,
    )) as NotFoundException;

    expect(refused).toBeInstanceOf(NotFoundException);
    expect(refused.getStatus()).toBe(404);
    expect(refused.message).toBe('Not Found');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(producer.enqueue).not.toHaveBeenCalled();
  });

  it('the readiness refusal precedes the scope refusal: a draft is notAuditable', async () => {
    const { prisma, producer, notes } = route();
    prisma.note.findFirst.mockResolvedValue({ ...READY, status: 'draft', auditScope: { mode: 'none' } });

    const refused = (await notes.reaudit(session, 'n1').catch((error: unknown) => error)) as ConflictException;

    expect(refused.message).toBe('error.note.notAuditable');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(producer.enqueue).not.toHaveBeenCalled();
  });

  it('the scope refusal precedes the lease: a none note with a live lease is auditDisabled', async () => {
    const { prisma, notes } = route();
    prisma.note.findFirst.mockResolvedValue({ ...READY, auditClaimedAt: at, auditScope: { mode: 'none' } });

    const refused = (await notes.reaudit(session, 'n1').catch((error: unknown) => error)) as ConflictException;

    expect(refused.message).toBe('error.note.auditDisabled');
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* The transcription settle                                                    */
/* -------------------------------------------------------------------------- */

const SEGMENTS = [{ i: 0, start: 0, end: 2.39, text: 'the deploy migrates first' }];

/** `NotesProcessor` with the collaborators each path touches; `notes.spec.ts`'s fakes, extended. */
function processor(options: { note?: Record<string, unknown> | null; auditClaim?: number; noteClaim?: number } = {}) {
  const events: string[] = [];
  // `@tx` marks a write that ran inside the transaction: the settle's promise
  // is that the ready write, the lease and the audit job are one write set.
  let inTx = 0;
  const mark = (name: string) => events.push(inTx > 0 ? `${name}@tx` : name);
  const note = options.note === undefined ? { ...READY, status: 'transcribing', audioKey: 'users/u1/notes/n1/source.mp3' } : options.note;
  const prisma = {
    note: {
      findUnique: vi.fn(async (_args: unknown) => note),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        mark(data.auditClaimedAt !== undefined ? 'claim:audit' : 'note:update');
        return { count: data.auditClaimedAt !== undefined ? (options.auditClaim ?? 1) : (options.noteClaim ?? 1) };
      }),
      update: vi.fn(async (_args: unknown) => ({})),
    },
    noteJob: {
      findUnique: vi.fn(async (_args: unknown) => ({ payload: null })),
      updateMany: vi.fn(async (_args: unknown) => ({ count: 1 })),
      update: vi.fn(async (_args: unknown) => ({})),
      create: vi.fn(async ({ data }: { data: { type: string } }) => {
        mark(`create:${data.type}`);
        return { id: `${data.type}-1`, ...data };
      }),
    },
    // The settle replaces its mention set inside the same transaction (#1446).
    noteReference: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 0 })),
    },
    $transaction: vi.fn(async (fn: (tx: typeof prisma) => Promise<unknown>) => {
      inTx += 1;
      try {
        const result = await fn(prisma);
        // Only a returned callback commits; a throw rolls back, as Prisma does.
        events.push('commit');
        return result;
      } catch (error) {
        events.push('rollback');
        throw error;
      } finally {
        inTx -= 1;
      }
    }),
  };
  const storage = { noteObjectKey: () => 'k', downloadToFile: vi.fn(async () => undefined), putObjectFile: vi.fn() };
  const speech = {
    provider: 'gen-api',
    model: 'gen-stt',
    speakers: false,
    probeSeconds: vi.fn(async () => 2.39),
    transcribe: vi.fn(async () => ({ segments: SEGMENTS, language: 'en', costMicros: 1 })),
  };
  const usage = { assertWithinBudget: vi.fn(async () => undefined), recordTranscription: vi.fn(async () => undefined) };
  const agents = { enqueue: vi.fn(async (_runId: string) => undefined) };
  const notes = {
    enqueue: vi.fn(async (_jobId: string, _noteId: string, type?: string) => {
      events.push(`enqueue:${type}`);
    }),
  };
  const config = { get: (key: string) => ({ MEMO_MAX_BYTES: 1_000, MEMO_MAX_MINUTES: 120, NOTE_AUDIT_MAX_WORKSPACES: 10 })[key] };
  // The note index (#1395): the settle writes chunks and flips `indexing → ready`
  // after its commit. A fake — this spec is about the audit, not the vectors.
  const indexer = {
    indexNote: vi.fn(async (_noteId: string) => undefined),
    deleteNote: vi.fn(async (_noteId: string) => undefined),
  };
  const built = new NotesProcessor(
    prisma as never,
    storage as never,
    speech as never,
    usage as never,
    config as never,
    { scopeFor: vi.fn() } as never,
    { principalFor: vi.fn() } as never,
    agents as never,
    notes as never,
    indexer as never,
    // The voice rung (#1563): the settle reaches it and it answers no rows.
    { matches: vi.fn(async () => []) } as never,
  );
  return { processor: built, prisma, storage, speech, usage, agents, notes, config, indexer, events };
}

describe('a note that reaches ready is audited once', () => {
  it('creates the audit job and the lease in the settle transaction, and enqueues after the commit', async () => {
    const { processor: run, prisma, notes, events } = processor();

    await run.process({ id: 'j1', name: 'transcribe', data: { noteId: 'n1' } } as never);

    // The settle's own claim runs outside; the transcript's write (now
    // `indexing`), the audit claim and the job are all inside one transaction,
    // and the enqueue follows its commit. The flip to `ready` is the plain write
    // after the commit, once the note's chunks are written (#1395).
    expect(events).toEqual([
      'note:update',
      'note:update@tx',
      'claim:audit@tx',
      'create:audit@tx',
      'commit',
      'note:update',
      'enqueue:audit',
    ]);
    expect(prisma.noteJob.create).toHaveBeenCalledTimes(1);
    expect(prisma.noteJob.create).toHaveBeenCalledWith({ data: { noteId: 'n1', type: 'audit' } });
    // …and the note is ready either way.
    expect(prisma.note.updateMany.mock.calls.map(([args]) => (args as { data: { status?: string } }).data.status)).toContain(
      'ready',
    );
    expect(notes.enqueue).toHaveBeenCalledWith('audit-1', 'n1', 'audit');
  });

  it('still lands ready with no audit job when a re-audit won the lease first', async () => {
    const { processor: run, prisma, notes, events } = processor({ auditClaim: 0 });

    await run.process({ id: 'j1', name: 'transcribe', data: { noteId: 'n1' } } as never);

    expect(events).toEqual(['note:update', 'note:update@tx', 'claim:audit@tx', 'commit', 'note:update']);
    expect(prisma.noteJob.create).not.toHaveBeenCalled();
    expect(notes.enqueue).not.toHaveBeenCalled();
    expect(prisma.note.updateMany.mock.calls.map(([args]) => (args as { data: { status?: string } }).data.status)).toContain(
      'ready',
    );
  });
});

/* -------------------------------------------------------------------------- */
/* The processor's audit branch                                                */
/* -------------------------------------------------------------------------- */

interface Member {
  workspaceId: string;
  userId: string;
  role: string;
  createdAt: Date;
  /** The workspace itself is live unless this says otherwise. */
  live?: boolean;
}

/**
 * The audit branch's fakes. `workspaceMember.findMany` applies the predicate
 * the planner passes (owner, non-guest, live workspace) and its own ordering —
 * a fake that returned fixtures regardless would let a lost ordering or a lost
 * role filter pass for the wrong reason.
 */
function fanout(options: {
  note?: Record<string, unknown> | null;
  transcript?: unknown;
  auditScope?: unknown;
  jobClaim?: number;
  members?: Member[];
  projects?: Array<{ id: string; workspaceId: string; restricted: boolean }>;
} = {}) {
  const members =
    options.members ??
    [
      { workspaceId: 'ws2', userId: 'u1', role: 'viewer', createdAt: new Date('2026-11-01T00:00:00Z') },
      { workspaceId: 'ws1', userId: 'u1', role: 'editor', createdAt: new Date('2026-11-02T00:00:00Z') },
      { workspaceId: 'ws3', userId: 'u1', role: 'guest', createdAt: new Date('2026-11-03T00:00:00Z') },
      { workspaceId: 'ws4', userId: 'u2', role: 'editor', createdAt: new Date('2026-11-04T00:00:00Z') },
      // Newest of all, and in a deleted workspace: the one the predicate must drop.
      { workspaceId: 'ws5', userId: 'u1', role: 'editor', createdAt: new Date('2026-11-05T00:00:00Z'), live: false },
    ];
  const note =
    options.note === undefined
      ? {
          ...READY,
          transcript: options.transcript === undefined ? READY.transcript : options.transcript,
          auditScope: options.auditScope ?? null,
          auditClaimedAt: at,
        }
      : options.note;
  const memberCalls: number[] = [];
  const projectCalls: number[] = [];
  const prisma = {
    note: { findUnique: vi.fn(async () => note), updateMany: vi.fn(async () => ({ count: 1 })) },
    noteJob: {
      updateMany: vi.fn(async () => ({ count: options.jobClaim ?? 1 })),
      update: vi.fn(async (_args: unknown) => ({})),
      create: vi.fn(),
      findUnique: vi.fn(),
    },
    workspaceMember: {
      findMany: vi.fn(async (args: { where: { userId: string; role: { not: string }; workspace: { deletedAt: null } } }) => {
        memberCalls.push(1);
        return members
          .filter(
            (member) =>
              member.userId === args.where.userId &&
              member.role !== args.where.role.not &&
              // `workspace: { deletedAt: null }` — a membership in a deleted
              // workspace is not one the audit may read.
              (args.where.workspace.deletedAt !== null || member.live !== false),
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      }),
    },
    project: {
      findMany: vi.fn(async (args: { where: { id: { in: string[] }; workspaceId: { in: string[] } } }) => {
        projectCalls.push(1);
        return (options.projects ?? []).filter(
          (project) =>
            args.where.id.in.includes(project.id) && args.where.workspaceId.in.includes(project.workspaceId),
        );
      }),
    },
    aiAgent: {
      findUnique: vi.fn(
        async (_args: { where: { workspaceId_key: { workspaceId: string; key: string } } }): Promise<{ id: string } | null> =>
          null,
      ),
    },
    agentRun: { create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: `run-${data.workspaceId}`, ...data })) },
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
  const agents = { enqueue: vi.fn(async (_runId: string) => undefined) };
  const config = { get: (key: string) => ({ MEMO_MAX_BYTES: 1_000, MEMO_MAX_MINUTES: 120, NOTE_AUDIT_MAX_WORKSPACES: 10 })[key] };
  const access = {
    principalFor: vi.fn(async (userId: string, locale: string) => ({ ...session, userId, locale })),
  };
  const permissions = {
    scopeFor: vi.fn(async (_principal: Principal, workspaceId: string) => ({
      workspaceId,
      bypass: true,
      guest: false,
      denied: new Set<string>(),
      granted: new Set<string>(),
    })),
  };
  const built = new NotesProcessor(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    config as never,
    permissions as never,
    access as never,
    agents as never,
    { enqueue: vi.fn() } as never,
    // The audit branch reads no note text of its own and indexes nothing.
    {} as never,
    // Nothing settles here either, so the matcher is never reached.
    { matches: vi.fn() } as never,
  );
  return { processor: built, prisma, agents, access, permissions, memberCalls, projectCalls };
}

const AUDIT_JOB = { id: 'aj1', name: 'audit', data: { noteId: 'n1' } };

describe("the processor's audit branch", () => {
  it('creates exactly one run per target, as the owner, with the pass’s narrowed projects', async () => {
    const { processor: run, prisma, agents, memberCalls, projectCalls } = fanout({
      auditScope: { mode: 'projects', projectIds: ['p1'] },
      projects: [{ id: 'p1', workspaceId: 'ws1', restricted: false }],
    });

    await run.process(AUDIT_JOB as never);

    // The planner's reads happened, once each.
    expect(memberCalls).toHaveLength(1);
    expect(projectCalls).toHaveLength(1);
    // One run, in the workspace that holds the named project — the guest's
    // workspace and another owner's are never enumerated.
    expect(prisma.agentRun.create).toHaveBeenCalledTimes(1);
    expect(prisma.agentRun.create).toHaveBeenCalledWith({
      data: {
        workspaceId: 'ws1',
        agentKey: 'note-auditor',
        agentId: null,
        trigger: 'manual',
        subjectKey: 'note:n1',
        createdBy: 'u1',
        locale: 'en',
        input: { noteAudit: { noteId: 'n1', projectIds: ['p1'] } },
      },
    });
    // The job closes done with counts and ids, and never the note's words. The
    // skipped workspace is named as an id as well as counted (#1439) — the
    // sweeper stamps `notes.audit_skipped` from the ids, so a partial audit
    // says which part it skipped.
    expect(prisma.noteJob.update).toHaveBeenCalledWith({
      where: { id: 'aj1' },
      data: {
        status: 'done',
        completedAt: expect.any(Date),
        payload: { runs: 1, skipped: 1, skippedWorkspaces: ['ws2'], runIds: ['run-ws1'] },
      },
    });
    expect(agents.enqueue).toHaveBeenCalledWith('run-ws1');
    // The audit branch never reads a job payload: that is the transcription's.
    expect(prisma.noteJob.findUnique).not.toHaveBeenCalled();
    // The lease stays held: the runs settle asynchronously, the sweeper clears it.
    expect(prisma.note.updateMany).not.toHaveBeenCalled();
  });

  it('does nothing on a re-delivered job: the claim moves no row', async () => {
    const { processor: run, prisma, agents, memberCalls } = fanout({ jobClaim: 0 });

    await run.process(AUDIT_JOB as never);

    expect(prisma.note.findUnique).not.toHaveBeenCalled();
    expect(memberCalls).toHaveLength(0);
    expect(prisma.agentRun.create).not.toHaveBeenCalled();
    expect(agents.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ['an audit narrowed to none', { auditScope: { mode: 'none' } }],
    ['a note with no usable transcript', { transcript: null }],
  ])('closes %s done, clears the lease it holds and starts no pass', async (_label, overrides) => {
    const { processor: run, prisma, agents } = fanout(overrides);

    await run.process(AUDIT_JOB as never);

    // Guarded on the value this pass saw: a lease a new request moved is its own.
    expect(prisma.note.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', auditClaimedAt: at },
      data: { auditClaimedAt: null },
    });
    expect(prisma.noteJob.update).toHaveBeenCalledWith({
      where: { id: 'aj1' },
      data: { status: 'done', completedAt: expect.any(Date), payload: { planned: 0 } },
    });
    expect(prisma.agentRun.create).not.toHaveBeenCalled();
    expect(agents.enqueue).not.toHaveBeenCalled();
  });

  it('fails the job with its own message when the note vanished', async () => {
    const { processor: run, prisma } = fanout({ note: null });

    await run.process(AUDIT_JOB as never);

    expect(prisma.noteJob.update).toHaveBeenCalledWith({
      where: { id: 'aj1' },
      data: {
        status: 'failed',
        error: { message: 'error.note.auditNoteMissing' },
        completedAt: expect.any(Date),
      },
    });
  });

  it('fills the per-workspace override row when one exists', async () => {
    const { processor: run, prisma } = fanout({ auditScope: { mode: 'all' } });
    prisma.aiAgent.findUnique.mockImplementation(async (args: { where: { workspaceId_key: { workspaceId: string } } }) => ({
      id: `override-${args.where.workspaceId_key.workspaceId}`,
    }));

    await run.process(AUDIT_JOB as never);

    // `all` reads both live non-guest memberships — not the guest's, not another
    // owner's, and not the one in the deleted workspace — each with its own
    // configuration.
    expect(prisma.agentRun.create.mock.calls.map(([args]) => (args as { data: { agentId: string } }).data.agentId)).toEqual([
      'override-ws1',
      'override-ws2',
    ]);
  });

  it('closes the job failed when the fan-out itself throws, and starts no pass', async () => {
    const { processor: run, prisma, agents, access } = fanout();
    // A disabled or removed owner is the common case: `principalFor` refuses it.
    access.principalFor.mockRejectedValueOnce(new Error('error.auth.runOwnerUnavailable'));

    await run.process(AUDIT_JOB as never);

    // Without this sink the row would stay `running` forever, hold the lease,
    // and answer no pass — the audit would vanish with nothing to read.
    expect(prisma.noteJob.update).toHaveBeenCalledWith({
      where: { id: 'aj1' },
      data: {
        status: 'failed',
        error: { message: 'error.auth.runOwnerUnavailable' },
        completedAt: expect.any(Date),
      },
    });
    expect(prisma.agentRun.create).not.toHaveBeenCalled();
    expect(agents.enqueue).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* The prompt                                                                  */
/* -------------------------------------------------------------------------- */

describe('the pass prompt', () => {
  const segments = [
    { i: 0, start: 0, end: 1, text: 'the deploy migrates first' },
    { i: 1, start: 1, end: 2, text: 'and rollback is manual' },
    { i: 2, start: 2, end: 3, text: 'a line the bound cut' },
  ];

  it('shows exactly the lines the query carried, and names the one tool it offers', () => {
    const prompt = noteAuditPrompt({
      title: 'Walk',
      segments,
      segmentIndices: [0, 1],
      candidates: [{ documentId: 'd1', title: 'Release runbook', snippet: 'migrate, then release' }],
    });

    expect(NOTE_AUDIT_TOOL_NAME).toBe('read_document');
    expect(prompt).toContain('[0] the deploy migrates first');
    expect(prompt).toContain('[1] and rollback is manual');
    // A line the pass never saw cannot be cited, so it is not shown.
    expect(prompt).not.toContain('a line the bound cut');
    expect(prompt).toContain('read_document');
  });

  it('keeps the title outside the untrusted wrapper and every page inside its own', () => {
    const prompt = noteAuditPrompt({
      title: 'Walk',
      segments,
      segmentIndices: [0],
      candidates: [{ documentId: 'd1', title: 'Release runbook', snippet: 'migrate, then release' }],
    });

    const noteBlock = /<note tool="note">([\s\S]*?)<\/note>/.exec(prompt);
    expect(noteBlock, 'the note block').not.toBeNull();
    expect(noteBlock![1]).not.toContain('Walk');
    const pageBlock = /<pages tool="[^"]*">([\s\S]*?)<\/pages>/.exec(prompt);
    expect(pageBlock, 'the page block').not.toBeNull();
    expect(pageBlock![1]).toContain('Release runbook');
    expect(pageBlock![1]).toContain('d1');
  });

  it('is built from one note and one page set, so no prompt can carry two workspaces', () => {
    // The builder's whole input is this pass's material: a target's pages are
    // the search's answer inside that target's scope, and the note is the
    // owner's own. There is no argument through which a second workspace's
    // text could arrive.
    const prompt = noteAuditPrompt({
      title: 'Walk',
      segments,
      segmentIndices: [0, 1],
      candidates: [{ documentId: 'wo-1', title: 'Only workspace one', snippet: 'only ws1 text' }],
    });
    expect(prompt).toContain('only ws1 text');
    expect(prompt.match(/<pages /g)).toHaveLength(1);
    // One note block too: the pass's whole input is one note and one page set.
    expect(prompt.match(/<note /g)).toHaveLength(1);
  });
});

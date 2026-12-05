import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { AiUsageService } from '../src/ai/ai-usage.service.js';
import type { AuditService } from '../src/auth/audit.service.js';
import type { Env } from '../src/config/env.js';
import type { GraphService } from '../src/graph/graph.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { bestVoiceMatch, SpeakerMatchService, type VoiceCandidate } from '../src/voice/speaker-match.js';
import { pcmLevel, SpeakerSamplingService, type SpeakerSample, type SpeakerSegment } from '../src/voice/speaker-sampling.js';
import { VOICE_CONSENT_VERSION, VOICE_EMBEDDING_DIM, VOICE_EMBEDDING_MODEL } from '../src/voice/voice.constants.js';
import { VOICE_SAMPLE_RATE, type VoiceEmbeddingService } from '../src/voice/voice.embedding.js';

/**
 * #1563: the voice matcher — `bestVoiceMatch` (pure) and the service's order of
 * operations; #1565 adds the usage row it writes and the tenancy cases.
 *
 * The graph and the sampler are faked by the brief's shape (`{ sample }`,
 * `{ nearestVoiceProfiles }`); Prisma is a hand-built fake that applies every
 * predicate the service asks for, and counts each read, so a "no profile / no
 * member" case proves the query was narrowed rather than merely answered.
 */

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const OTHER_WORKSPACE = '22222222-2222-4222-8222-222222222222';
/** The memo's uploader / the note's owner — who a matching run is billed to. */
const OWNER = 'u-owner';
/** What every run here read; only the audit row's target uses it. */
const MEMO = { kind: 'memo', id: 'memo-1' } as const;

const ANNA = { userId: 'u1', displayName: 'Anna Petrova' };
const BORIS = { userId: 'u2', displayName: 'Boris Sokolov' };

interface ProfileFixture {
  id: string;
  userId: string;
  workspaceId?: string;
  revokedAt?: Date | null;
  consentVersion?: string;
  model?: string;
  dimension?: number;
}

const profile = (id: string, userId: string, overrides: Partial<ProfileFixture> = {}): ProfileFixture => ({ id, userId, ...overrides });

/**
 * The two reads `voiceGateOpen` makes plus the three `memberNames` makes, with
 * their predicates applied — a fake that returns its fixture regardless of
 * `where` would pass every negative case for the wrong reason. Each filter is
 * conditional on the `where` naming the column, so dropping one predicate from
 * the service lets the fixture it must exclude through and turns the case red.
 * Each delegate bumps its own counter, so "the sampler was not called" can sit
 * beside "no profile was read".
 */
class FakePrisma {
  readonly reads = { settings: 0, profiles: 0, members: 0, users: 0 };

  constructor(
    private readonly options: {
      voiceProfiles?: string | null;
      profiles?: readonly ProfileFixture[];
      members?: ReadonlyArray<{ userId: string; displayName: string; workspaceId?: string }>;
    } = {},
  ) {}

  readonly workspaceSettings = {
    findUnique: async ({ where }: { where: { workspaceId: string } }) => {
      this.reads.settings++;
      if (where.workspaceId !== WORKSPACE) return null;
      return { voiceProfiles: this.options.voiceProfiles ?? null };
    },
  };

  readonly voiceProfile = {
    findMany: async ({
      where,
    }: {
      where: { workspaceId?: string; revokedAt?: null; consentVersion?: string; model?: string; dimension?: number };
    }) => {
      this.reads.profiles++;
      return (this.options.profiles ?? [])
        .filter((row) => (where.workspaceId === undefined ? true : (row.workspaceId ?? WORKSPACE) === where.workspaceId))
        .filter((row) => (where.revokedAt === null ? (row.revokedAt ?? null) === null : true))
        .filter((row) => (where.consentVersion === undefined ? true : (row.consentVersion ?? VOICE_CONSENT_VERSION) === where.consentVersion))
        .filter((row) => (where.model === undefined ? true : (row.model ?? VOICE_EMBEDDING_MODEL) === where.model))
        .filter((row) => (where.dimension === undefined ? true : (row.dimension ?? VOICE_EMBEDDING_DIM) === where.dimension))
        .map((row) => ({ id: row.id, userId: row.userId }));
    },
  };

  readonly workspaceMember = {
    findMany: async ({ where }: { where: { workspaceId?: string } }) => {
      this.reads.members++;
      return (this.options.members ?? [])
        .filter((member) => (where.workspaceId === undefined ? true : (member.workspaceId ?? WORKSPACE) === where.workspaceId))
        .map((member) => ({ userId: member.userId }));
    },
  };

  readonly user = {
    findMany: async ({ where }: { where: { id: { in: string[] } } }) => {
      this.reads.users++;
      const wanted = new Set(where.id.in);
      return (this.options.members ?? [])
        .filter((member) => wanted.has(member.userId))
        .map((member) => ({ id: member.userId, displayName: member.displayName }));
    },
  };
}

const config = (ceiling: boolean, auto: { threshold?: number; margin?: number } = {}) =>
  ({
    get: (key: string) =>
      key === 'VOICE_PROFILES_ENABLED'
        ? ceiling
        : key === 'SPEAKER_AUTO_THRESHOLD'
          ? (auto.threshold ?? 1)
          : key === 'SPEAKER_AUTO_MARGIN'
            ? (auto.margin ?? 1)
            : undefined,
  }) as unknown as ConfigService<Env, true>;

const turn = (start: number, end: number, speaker?: string): SpeakerSegment => ({ start, end, speaker });

const sample = (label: string, embedding: number[]): SpeakerSample => ({
  label,
  embedding: Float32Array.from(embedding),
  voicedSeconds: 10,
});

const harness = (
  options: {
    ceiling?: boolean;
    setting?: string | null;
    profiles?: readonly ProfileFixture[];
    members?: ReadonlyArray<{ userId: string; displayName: string; workspaceId?: string }>;
    samples?: readonly SpeakerSample[];
    /** What the graph answers — deliberately unfiltered, so the service's re-filter is under test. */
    hits?: ReadonlyArray<{ profileId: string; userId: string; score: number }>;
    /** Per-query answers, in order, when one run's labels must get different hits. */
    hitsByQuery?: ReadonlyArray<ReadonlyArray<{ profileId: string; userId: string; score: number }>>;
    /** The two auto lines the run reads; the deployed defaults are 1.0/1.0. */
    auto?: { threshold?: number; margin?: number };
    samplerFails?: boolean;
    graphFails?: boolean;
  } = {},
) => {
  const prisma = new FakePrisma({
    voiceProfiles: options.setting === undefined ? 'allow' : options.setting,
    profiles: options.profiles ?? [profile('p1', ANNA.userId)],
    members: options.members ?? [ANNA],
  });
  let query = 0;
  const graph = {
    nearestVoiceProfiles: vi.fn(async () => {
      if (options.graphFails) throw new Error('the voice graph is down');
      return options.hitsByQuery?.[query++] ?? options.hits ?? [];
    }),
  };
  const sampling = {
    sample: vi.fn(async () => {
      if (options.samplerFails) throw new Error('the voice embedding artifact is not available');
      return options.samples ?? [];
    }),
  };
  const usage = { recordSpeakerMatch: vi.fn(async (_input: Record<string, unknown>) => undefined) };
  const audit = { record: vi.fn(async (_input: Record<string, unknown>) => undefined) };
  const service = new SpeakerMatchService(
    prisma as unknown as PrismaService,
    graph as unknown as GraphService,
    sampling as unknown as SpeakerSamplingService,
    config(options.ceiling ?? true, options.auto),
    usage as unknown as AiUsageService,
    audit as unknown as AuditService,
  );
  return { service, graph, sampling, prisma, usage, audit };
};

describe('bestVoiceMatch (#1563)', () => {
  it('picks the highest score and measures the margin over the next distinct person', () => {
    const candidates: VoiceCandidate[] = [
      { profileId: 'p1', userId: ANNA.userId, score: 0.82 },
      { profileId: 'p2', userId: BORIS.userId, score: 0.71 },
    ];
    const best = bestVoiceMatch(candidates);
    expect(best?.userId).toBe(ANNA.userId);
    expect(best?.confidence).toBe(0.82);
    expect(best?.margin).toBeCloseTo(0.11, 10);
  });

  it('a second profile of the same person is not a competitor', () => {
    // Sans dedupe the runner-up would be u1's own 0.88 and the margin 0.02; the
    // lead that counts is over BORIS's 0.85.
    const candidates: VoiceCandidate[] = [
      { profileId: 'p1', userId: ANNA.userId, score: 0.9 },
      { profileId: 'p2', userId: ANNA.userId, score: 0.88 },
      { profileId: 'p3', userId: BORIS.userId, score: 0.85 },
    ];
    const best = bestVoiceMatch(candidates);
    expect(best?.userId).toBe(ANNA.userId);
    expect(best?.confidence).toBe(0.9);
    expect(best?.margin).toBeCloseTo(0.05, 10);
  });

  it('takes the nearest rival for the margin, not the lowest-scoring one', () => {
    const best = bestVoiceMatch([
      { profileId: 'p1', userId: ANNA.userId, score: 0.9 },
      { profileId: 'p2', userId: BORIS.userId, score: 0.85 },
      { profileId: 'p3', userId: 'u3', score: 0.4 },
    ]);
    expect(best?.userId).toBe(ANNA.userId);
    expect(best?.margin).toBeCloseTo(0.05, 10);
  });

  it('keeps the highest score when the same person holds several profiles', () => {
    const candidates: VoiceCandidate[] = [
      { profileId: 'p1', userId: ANNA.userId, score: 0.6 },
      { profileId: 'p2', userId: ANNA.userId, score: 0.78 },
    ];
    expect(bestVoiceMatch(candidates)).toEqual({ userId: ANNA.userId, confidence: 0.78, margin: null });
  });

  it('returns a null margin for one candidate, because one profile measures no lead', () => {
    expect(bestVoiceMatch([{ profileId: 'p1', userId: ANNA.userId, score: 0.7 }])).toEqual({
      userId: ANNA.userId,
      confidence: 0.7,
      margin: null,
    });
  });

  it('answers null for no candidates', () => {
    expect(bestVoiceMatch([])).toBeNull();
  });
});

describe('SpeakerMatchService (#1563)', () => {
  it('does nothing for an unfiled note: no gate read, no profile read, no sample, no row', async () => {
    const h = harness({ samples: [sample('Speaker 1', [1, 0])] });
    await expect(
      h.service.matches({ workspaceId: null, file: '/recording.opus', segments: [turn(0, 5, 'Speaker 1')], ownerId: OWNER, resource: MEMO }),
    ).resolves.toEqual([]);
    expect(h.prisma.reads).toEqual({ settings: 0, profiles: 0, members: 0, users: 0 });
    expect(h.sampling.sample).not.toHaveBeenCalled();
    expect(h.graph.nearestVoiceProfiles).not.toHaveBeenCalled();
    expect(h.usage.recordSpeakerMatch).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('does nothing when the platform ceiling is off', async () => {
    const h = harness({ ceiling: false, samples: [sample('Speaker 1', [1, 0])] });
    await expect(
      h.service.matches({ workspaceId: WORKSPACE, file: '/recording.opus', segments: [turn(0, 5, 'Speaker 1')], ownerId: OWNER, resource: MEMO }),
    ).resolves.toEqual([]);
    expect(h.prisma.reads).toEqual({ settings: 0, profiles: 0, members: 0, users: 0 });
    expect(h.sampling.sample).not.toHaveBeenCalled();
    expect(h.graph.nearestVoiceProfiles).not.toHaveBeenCalled();
    expect(h.usage.recordSpeakerMatch).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it("does nothing when the workspace's own switch is not 'allow'", async () => {
    const h = harness({ setting: null, samples: [sample('Speaker 1', [1, 0])] });
    await expect(
      h.service.matches({ workspaceId: WORKSPACE, file: '/recording.opus', segments: [turn(0, 5, 'Speaker 1')], ownerId: OWNER, resource: MEMO }),
    ).resolves.toEqual([]);
    expect(h.prisma.reads.settings).toBe(1);
    expect(h.prisma.reads.profiles).toBe(0);
    expect(h.sampling.sample).not.toHaveBeenCalled();
    expect(h.graph.nearestVoiceProfiles).not.toHaveBeenCalled();
    expect(h.usage.recordSpeakerMatch).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('does nothing, and samples nothing, when no profile is active', async () => {
    const h = harness({ profiles: [], samples: [sample('Speaker 1', [1, 0])] });
    await expect(
      h.service.matches({ workspaceId: WORKSPACE, file: '/recording.opus', segments: [turn(0, 5, 'Speaker 1')], ownerId: OWNER, resource: MEMO }),
    ).resolves.toEqual([]);
    expect(h.prisma.reads.profiles).toBe(1);
    expect(h.sampling.sample).not.toHaveBeenCalled();
    expect(h.graph.nearestVoiceProfiles).not.toHaveBeenCalled();
    expect(h.usage.recordSpeakerMatch).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('drops a profile whose owner has left the workspace, and then samples nothing', async () => {
    // The row is active by every column the query reads; only membership excludes it.
    const h = harness({ profiles: [profile('p1', ANNA.userId)], members: [BORIS], samples: [sample('Speaker 1', [1, 0])] });
    await expect(
      h.service.matches({ workspaceId: WORKSPACE, file: '/recording.opus', segments: [turn(0, 5, 'Speaker 1')], ownerId: OWNER, resource: MEMO }),
    ).resolves.toEqual([]);
    expect(h.prisma.reads.members).toBe(1);
    expect(h.sampling.sample).not.toHaveBeenCalled();
    expect(h.graph.nearestVoiceProfiles).not.toHaveBeenCalled();
    expect(h.usage.recordSpeakerMatch).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('never hands the sampler a label the exact rungs already resolved', async () => {
    const h = harness({
      samples: [sample('Speaker 2', [0, 1])],
      hits: [{ profileId: 'p1', userId: ANNA.userId, score: 0.9 }],
      profiles: [profile('p1', ANNA.userId)],
      members: [ANNA],
    });
    const rows = await h.service.matches({
      workspaceId: WORKSPACE,
      file: '/recording.opus',
      segments: [turn(0, 5, 'Speaker 1'), turn(10, 15, 'Speaker 2')],
      resolvedLabels: ['Speaker 1'],
      ownerId: OWNER,
      resource: MEMO,
    });
    expect(h.sampling.sample).toHaveBeenCalledTimes(1);
    expect(h.sampling.sample).toHaveBeenCalledWith('/recording.opus', [{ start: 10, end: 15, speaker: 'Speaker 2' }]);
    expect(rows.map((row) => row.label)).toEqual(['Speaker 2']);
  });

  it('writes one row per label with the pinned model, one decidedAt, and keeps a below-threshold candidate', async () => {
    const h = harness({
      samples: [sample('Speaker 1', [1, 0]), sample('Speaker 2', [0, 1])],
      hits: [
        { profileId: 'p1', userId: ANNA.userId, score: 0.35 },
        { profileId: 'p2', userId: BORIS.userId, score: 0.3 },
      ],
      profiles: [profile('p1', ANNA.userId), profile('p2', BORIS.userId)],
      members: [ANNA, BORIS],
    });
    const rows = await h.service.matches({
      workspaceId: WORKSPACE,
      file: '/recording.opus',
      segments: [turn(0, 5, 'Speaker 1'), turn(10, 15, 'Speaker 2')],
      ownerId: OWNER,
      resource: MEMO,
    });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.label)).toEqual(['Speaker 1', 'Speaker 2']);
    // 0.35 is far under the 1.0 auto line; it is still stored for 3.3 to classify.
    expect(rows[0]).toMatchObject({
      label: 'Speaker 1',
      userId: ANNA.userId,
      confidence: 0.35,
      model: VOICE_EMBEDDING_MODEL,
      evidence: 'voice',
    });
    expect(rows[0]!.margin).toBeCloseTo(0.05, 10);
    expect(rows.every((row) => row.evidence === 'voice')).toBe(true);
    expect(rows.every((row) => row.model === VOICE_EMBEDDING_MODEL)).toBe(true);
    expect(rows[1]!.decidedAt).toBe(rows[0]!.decidedAt);
    expect(new Date(rows[0]!.decidedAt).toISOString()).toBe(rows[0]!.decidedAt);
  });

  it('bills one row for two labels with what it embedded, the owner and the workspace', async () => {
    // Two 10 s samples -> one `speaker-match` row of 20 s, never one per label;
    // the call's exact shape also pins that no token or cost field is sent.
    const h = harness({
      samples: [sample('Speaker 1', [1, 0]), sample('Speaker 2', [0, 1])],
      hits: [{ profileId: 'p1', userId: ANNA.userId, score: 0.9 }],
    });
    const rows = await h.service.matches({
      workspaceId: WORKSPACE,
      file: '/recording.opus',
      segments: [turn(0, 5, 'Speaker 1'), turn(10, 15, 'Speaker 2')],
      ownerId: OWNER,
      resource: MEMO,
    });
    expect(rows).toHaveLength(2);
    expect(h.usage.recordSpeakerMatch).toHaveBeenCalledTimes(1);
    expect(h.usage.recordSpeakerMatch).toHaveBeenCalledWith({
      workspaceId: WORKSPACE,
      userId: OWNER,
      model: VOICE_EMBEDDING_MODEL,
      audioSeconds: 20,
      durationMs: expect.any(Number),
      ok: true,
    });
  });

  it('audits one voice.matched row per successful run, with counts only', async () => {
    const h = harness({
      samples: [sample('Speaker 1', [1, 0]), sample('Speaker 2', [0, 1])],
      hits: [{ profileId: 'p1', userId: ANNA.userId, score: 0.9 }],
    });
    const rows = await h.service.matches({
      workspaceId: WORKSPACE,
      file: '/recording.opus',
      segments: [turn(0, 5, 'Speaker 1'), turn(10, 15, 'Speaker 2')],
      ownerId: OWNER,
      resource: MEMO,
    });
    expect(rows).toHaveLength(2);
    expect(h.audit.record).toHaveBeenCalledTimes(1);
    expect(h.audit.record).toHaveBeenCalledWith({
      workspaceId: WORKSPACE,
      actor: OWNER,
      action: 'voice.matched',
      params: { labels: 2, matched: 2, auto: 0 },
      target: MEMO.id,
      ok: true,
    });
    // Counts, never anything that could reconstruct a voice: the params are
    // exactly the three numbers, and no label text rides beside them.
    const entry = h.audit.record.mock.calls[0]![0] as { params: Record<string, unknown> };
    expect(Object.keys(entry.params)).toEqual(['labels', 'matched', 'auto']);
    expect(JSON.stringify(entry)).not.toMatch(/embedding|vector|sample|Speaker 1/);
  });

  it('counts auto only for rows that clear both lines at the time of the run', async () => {
    const h = harness({
      auto: { threshold: 0.8, margin: 0.1 },
      samples: [sample('Speaker 1', [1, 0]), sample('Speaker 2', [0, 1])],
      profiles: [profile('p1', ANNA.userId), profile('p2', BORIS.userId)],
      members: [ANNA, BORIS],
      hitsByQuery: [
        [
          { profileId: 'p1', userId: ANNA.userId, score: 0.9 },
          { profileId: 'p2', userId: BORIS.userId, score: 0.7 },
        ],
        [
          { profileId: 'p1', userId: ANNA.userId, score: 0.9 },
          { profileId: 'p2', userId: BORIS.userId, score: 0.85 },
        ],
      ],
    });
    const rows = await h.service.matches({
      workspaceId: WORKSPACE,
      file: '/recording.opus',
      segments: [turn(0, 5, 'Speaker 1'), turn(10, 15, 'Speaker 2')],
      ownerId: OWNER,
      resource: MEMO,
    });
    // Both rows are stored as suggestions; only the 0.2 lead clears 0.8/0.1.
    expect(rows).toHaveLength(2);
    expect(rows[0]!.margin).toBeCloseTo(0.2, 10);
    expect(rows[1]!.margin).toBeCloseTo(0.05, 10);
    expect(h.audit.record).toHaveBeenCalledTimes(1);
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'voice.matched', params: { labels: 2, matched: 2, auto: 1 } }),
    );
  });

  it('audits a failed run once, with zero writes, and still rethrows', async () => {
    const h = harness({ samples: [sample('Speaker 1', [1, 0]), sample('Speaker 2', [0, 1])], graphFails: true });
    await expect(
      h.service.matches({
        workspaceId: WORKSPACE,
        file: '/recording.opus',
        segments: [turn(0, 5, 'Speaker 1'), turn(10, 15, 'Speaker 2')],
        ownerId: OWNER,
        resource: MEMO,
      }),
    ).rejects.toThrow(/voice graph is down/);
    // Both labels were embedded, so they are billed; no row was persisted, so
    // the audit says zero writes and carries the reason.
    expect(h.audit.record).toHaveBeenCalledTimes(1);
    expect(h.audit.record).toHaveBeenCalledWith({
      workspaceId: WORKSPACE,
      actor: OWNER,
      action: 'voice.matched',
      params: { labels: 2, matched: 0, auto: 0 },
      target: MEMO.id,
      ok: false,
      error: 'the voice graph is down',
    });
  });

  it('keeps one row per label even if the sampler answers the same label twice', async () => {
    const h = harness({
      samples: [sample('Speaker 1', [1, 0]), sample('Speaker 1', [0, 1])],
      hits: [{ profileId: 'p1', userId: ANNA.userId, score: 0.9 }],
    });
    const rows = await h.service.matches({
      workspaceId: WORKSPACE,
      file: '/recording.opus',
      // Two turns of one voice: the sampler groups them into one sample in
      // production, and the writer must still never emit two rows.
      segments: [turn(0, 5, 'Speaker 1'), turn(10, 15, 'Speaker 1')],
      ownerId: OWNER,
      resource: MEMO,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ label: 'Speaker 1', userId: ANNA.userId });
  });

  it('drops a hit outside the PG set, a non-member owner and a stamp that disagrees with the row', async () => {
    // p1 is the only active, member-owned profile. The graph answers an orphan
    // (p9), a vector whose owner is not a member (p2) and a hit whose userId is
    // not the row's — none of them may be served.
    const h = harness({
      samples: [sample('Speaker 1', [1, 0])],
      profiles: [profile('p1', ANNA.userId), profile('p2', BORIS.userId)],
      members: [ANNA],
      hits: [
        { profileId: 'p9', userId: ANNA.userId, score: 0.99 },
        { profileId: 'p2', userId: BORIS.userId, score: 0.95 },
        { profileId: 'p1', userId: BORIS.userId, score: 0.9 },
        { profileId: 'p1', userId: ANNA.userId, score: 0.8 },
      ],
    });
    const rows = await h.service.matches({
      workspaceId: WORKSPACE,
      file: '/recording.opus',
      segments: [turn(0, 5, 'Speaker 1')],
      ownerId: OWNER,
      resource: MEMO,
    });
    expect(rows).toHaveLength(1);
    // p1's 0.8 is the one surviving candidate, so there is no lead to measure.
    expect(rows[0]).toMatchObject({ label: 'Speaker 1', userId: ANNA.userId, confidence: 0.8, margin: null });
  });

  it('asks the index for at most three profiles and hands it the rest of the PG set', async () => {
    const h = harness({
      samples: [sample('Speaker 1', [1, 0, 0])],
      profiles: [profile('p1', 'u1'), profile('p2', 'u2'), profile('p3', 'u3'), profile('p4', 'u4')],
      members: [
        { userId: 'u1', displayName: 'One' },
        { userId: 'u2', displayName: 'Two' },
        { userId: 'u3', displayName: 'Three' },
        { userId: 'u4', displayName: 'Four' },
      ],
      hits: [],
    });
    await expect(
      h.service.matches({ workspaceId: WORKSPACE, file: '/recording.opus', segments: [turn(0, 5, 'Speaker 1')], ownerId: OWNER, resource: MEMO }),
    ).resolves.toEqual([]);
    expect(h.graph.nearestVoiceProfiles).toHaveBeenCalledWith(WORKSPACE, ['p1', 'p2', 'p3', 'p4'], [1, 0, 0], 3);
  });

  it('propagates a sampler failure and writes no row, so the processor is what keeps the transcript', async () => {
    const h = harness({ samplerFails: true });
    await expect(
      h.service.matches({ workspaceId: WORKSPACE, file: '/recording.opus', segments: [turn(0, 5, 'Speaker 1')], ownerId: OWNER, resource: MEMO }),
    ).rejects.toThrow(/not available/);
    expect(h.graph.nearestVoiceProfiles).not.toHaveBeenCalled();
    // Nothing was embedded, so there is nothing to bill.
    expect(h.usage.recordSpeakerMatch).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('writes no row when the sampler embedded nothing', async () => {
    const h = harness({ samples: [] });
    await expect(
      h.service.matches({ workspaceId: WORKSPACE, file: '/recording.opus', segments: [turn(0, 5, 'Speaker 1')], ownerId: OWNER, resource: MEMO }),
    ).resolves.toEqual([]);
    expect(h.prisma.reads.profiles).toBe(1);
    expect(h.graph.nearestVoiceProfiles).not.toHaveBeenCalled();
    // Not a zero row: the run reached no embedding, so there is no work to bill.
    expect(h.usage.recordSpeakerMatch).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('records ok: false with the summed seconds when the graph fails, then rethrows', async () => {
    const h = harness({ samples: [sample('Speaker 1', [1, 0]), sample('Speaker 2', [0, 1])], graphFails: true });
    await expect(
      h.service.matches({
        workspaceId: WORKSPACE,
        file: '/recording.opus',
        segments: [turn(0, 5, 'Speaker 1'), turn(10, 15, 'Speaker 2')],
        ownerId: OWNER,
        resource: MEMO,
      }),
    ).rejects.toThrow(/voice graph is down/);
    // Both labels were embedded before the graph answered, so both are billed:
    // the processors' catch keeps the transcript, and the row says why there
    // are no matches in it.
    expect(h.usage.recordSpeakerMatch).toHaveBeenCalledTimes(1);
    expect(h.usage.recordSpeakerMatch).toHaveBeenCalledWith({
      workspaceId: WORKSPACE,
      userId: OWNER,
      model: VOICE_EMBEDDING_MODEL,
      audioSeconds: 20,
      durationMs: expect.any(Number),
      ok: false,
      error: 'the voice graph is down',
    });
  });

  it('queries only a profile whose consent, model and dimension are current', async () => {
    // One active row per stale shape: revoked, an older consent, another model,
    // another dimension. Each must be excluded by the PG read's own predicate.
    const h = harness({
      samples: [sample('Speaker 1', [1, 0])],
      profiles: [
        profile('p1', ANNA.userId),
        profile('p-revoked', ANNA.userId, { revokedAt: new Date('2026-12-01T00:00:00Z') }),
        profile('p-consent', ANNA.userId, { consentVersion: 'v0' }),
        profile('p-model', ANNA.userId, { model: 'other/model' }),
        profile('p-dim', ANNA.userId, { dimension: 512 }),
      ],
      members: [ANNA],
      hits: [{ profileId: 'p1', userId: ANNA.userId, score: 0.7 }],
    });
    await h.service.matches({ workspaceId: WORKSPACE, file: '/recording.opus', segments: [turn(0, 5, 'Speaker 1')], ownerId: OWNER, resource: MEMO });
    expect(h.graph.nearestVoiceProfiles).toHaveBeenCalledWith(WORKSPACE, ['p1'], [1, 0], 1);
  });

  it('queries only the profile set the gate and membership left', async () => {
    // The second workspace's profile belongs to ANNA, a member here: only the
    // query's workspace predicate can exclude it, so dropping the predicate
    // changes the profile set the graph is asked about.
    const h = harness({
      samples: [sample('Speaker 1', [1, 0])],
      profiles: [profile('p1', ANNA.userId), profile('p-other', ANNA.userId, { workspaceId: OTHER_WORKSPACE })],
      members: [ANNA],
      hits: [{ profileId: 'p1', userId: ANNA.userId, score: 0.7 }],
    });
    await h.service.matches({ workspaceId: WORKSPACE, file: '/recording.opus', segments: [turn(0, 5, 'Speaker 1')], ownerId: OWNER, resource: MEMO });
    expect(h.graph.nearestVoiceProfiles).toHaveBeenCalledWith(WORKSPACE, ['p1'], [1, 0], 1);
  });

  it("serves nothing from another workspace's profile, even when the graph answers its vector", async () => {
    // Same fixture as the case above, and the graph now answers only p-other —
    // the answer is not trusted against a set the service built. Dropping the
    // PG read's `workspaceId` puts p-other in `owners` and this row is served.
    const h = harness({
      samples: [sample('Speaker 1', [1, 0])],
      profiles: [profile('p1', ANNA.userId), profile('p-other', ANNA.userId, { workspaceId: OTHER_WORKSPACE })],
      members: [ANNA],
      hits: [{ profileId: 'p-other', userId: ANNA.userId, score: 0.99 }],
    });
    const rows = await h.service.matches({
      workspaceId: WORKSPACE,
      file: '/recording.opus',
      segments: [turn(0, 5, 'Speaker 1')],
      ownerId: OWNER,
      resource: MEMO,
    });
    expect(rows).toEqual([]);
    expect(h.graph.nearestVoiceProfiles).toHaveBeenCalledWith(WORKSPACE, ['p1'], [1, 0], 1);
  });

  it("never serves a revoked profile's leftover vector", async () => {
    // p-revoked is identical to the active row except for `revokedAt`, and its
    // owner is a member: only the PG predicate keeps its vector out, and its
    // 0.99 would beat the active profile's 0.7 if the filter were dropped.
    const h = harness({
      samples: [sample('Speaker 1', [1, 0])],
      profiles: [profile('p1', ANNA.userId), profile('p-revoked', BORIS.userId, { revokedAt: new Date('2026-12-01T00:00:00Z') })],
      members: [ANNA, BORIS],
      hits: [
        { profileId: 'p-revoked', userId: BORIS.userId, score: 0.99 },
        { profileId: 'p1', userId: ANNA.userId, score: 0.7 },
      ],
    });
    const rows = await h.service.matches({
      workspaceId: WORKSPACE,
      file: '/recording.opus',
      segments: [turn(0, 5, 'Speaker 1')],
      ownerId: OWNER,
      resource: MEMO,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ label: 'Speaker 1', userId: ANNA.userId, confidence: 0.7 });
    expect(h.graph.nearestVoiceProfiles).toHaveBeenCalledWith(WORKSPACE, ['p1'], [1, 0], 1);
  });
});

/**
 * #1576: a joined sample is measured with the enrollment gate's own lines
 * before it is embedded — RMS mean and peak, the `volumedetect` definition
 * `VOICE_SILENT_MEAN_DB` was calibrated on — and a silent or clipped label is
 * skipped, never compared or billed. The 3 s floor is pinned here beside the
 * quality skip it runs after; a `null`-margin voice row stays a suggestion,
 * which `memo-speakers.spec.ts` already pins.
 */
describe('speaker sampling quality (#1576)', () => {
  const SEGMENT: SpeakerSegment[] = [{ start: 0, end: 3, speaker: 'Speaker 1' }];
  const constant = (value: number, samples = 3 * VOICE_SAMPLE_RATE) => new Float32Array(samples).fill(value);

  /** The sampler with its ffmpeg cut faked: one joined PCM for every range, and an `embed` spy. */
  function sampler(pcm: Float32Array) {
    const embed = vi.fn(async () => Float32Array.from([1, 0]));
    class FakeSampler extends SpeakerSamplingService {
      protected override async decodeRange(): Promise<Float32Array> {
        return pcm;
      }
    }
    const service = new FakeSampler(
      { get: (key: string) => (key === 'SPEAKER_MIN_SECONDS' ? 3 : undefined) } as unknown as ConfigService<Env, true>,
      { available: () => true, embed } as unknown as VoiceEmbeddingService,
    );
    return { service, embed };
  }

  it('measures a joined sample as volumedetect does: RMS mean and peak in dBFS', () => {
    // A constant 0.1 is −20 dB on both definitions; the half-silent 0.2 case separates RMS (−17.0 dB) from the absolute mean (−20.0 dB).
    expect(pcmLevel(constant(0.1))!.mean).toBeCloseTo(-20, 6);
    expect(pcmLevel(constant(0.1))!.max).toBeCloseTo(-20, 6);
    // Half the samples at 0.2 and half silent: RMS is not the mean of the magnitudes.
    const square = new Float32Array(4).fill(0);
    square[0] = 0.2;
    square[1] = 0.2;
    expect(pcmLevel(square)!.mean).toBeCloseTo(20 * Math.log10(Math.sqrt(0.08 / 4)), 6);
    // Peak is max|x|, which the mean above cannot stand in for: −13.98 dB against −17.0 dB here.
    expect(pcmLevel(square)!.max).toBeCloseTo(20 * Math.log10(0.2), 6);
    expect(pcmLevel(new Float32Array(0))).toBeNull();
    expect(pcmLevel(constant(0))).toBeNull();
    expect(pcmLevel(Float32Array.from([0.1, Number.NaN]))).toBeNull();
  });

  it('skips a silent or clipped sample before the embedding and embeds a clean one', async () => {
    for (const [name, pcm] of [['silent', constant(0)], ['clipped', constant(0.999)]] as const) {
      const { service, embed } = sampler(pcm);
      await expect(service.sample('/recording.opus', SEGMENT), name).resolves.toEqual([]);
      expect(embed, name).not.toHaveBeenCalled();
    }
    const { service, embed } = sampler(constant(0.1));
    const samples = await service.sample('/recording.opus', SEGMENT);
    expect(samples.map((entry) => entry.label)).toEqual(['Speaker 1']);
    expect(embed).toHaveBeenCalledTimes(1);
  });

  it('keeps the shipped 3 s floor: 47,999 samples at 16 kHz produce no sample', async () => {
    const { service, embed } = sampler(new Float32Array(47_999).fill(0.1));
    await expect(service.sample('/recording.opus', SEGMENT)).resolves.toEqual([]);
    expect(embed).not.toHaveBeenCalled();
  });
});

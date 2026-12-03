import { describe, expect, it, vi } from 'vitest';
import { VOICE_EMBEDDING_DIM, VOICE_SINGLE_VOICE_MIN } from '../src/voice/voice.constants.js';
import { VoiceProcessor } from '../src/voice/voice.processor.js';
import { StorageService } from '../src/storage/storage.service.js';

/**
 * #1557: the enrollment's worker half, with every collaborator faked.
 *
 * What is pinned: the row is re-read before anything is embedded (a revoked or
 * deleted consent embeds nothing); the gates are read **again** on execution and
 * a closed one voids the enrollment completely; a missing artifact fails the job
 * and leaves the row and the sample for the retry, while a multi-voice refusal
 * deletes both; the vector write is preceded by the bootstrap and followed by
 * the prefix purge and one audit row that carries no biometric value.
 */

type Row = { workspaceId: string; userId: string; consentVersion: string; revokedAt: Date | null };

const JOB = { data: { profileId: 'p1', key: 'workspaces/w1/voice/u1/p1.wav' } } as never;

/** The S3 config is read in the constructor only: the real key builders are used, no client ever dials. */
const STORAGE_CONFIG: Record<string, unknown> = {
  S3_BUCKET: 'knowledge',
  REVISION_MAX_BYTES: 10 * 1024 * 1024,
  S3_ENDPOINT: 'http://127.0.0.1:9000',
  S3_PUBLIC_ENDPOINT: undefined,
  S3_REGION: 'us-east-1',
  S3_FORCE_PATH_STYLE: true,
  S3_ACCESS_KEY: 'key',
  S3_SECRET_KEY: 'secret',
};

/** One voice: every sample points the same way, so the halves agree. */
const oneVoice = (length = 4000) => new Float32Array(length).fill(3);
/**
 * Two voices: the second half points the other way — a live disagreement, not
 * signal against silence, which is the shape a spliced sample has.
 */
const twoVoices = (length = 4000) => Float32Array.from({ length }, (_, i) => (i < length / 2 ? 3 : -3));

const ROW: Row = { workspaceId: 'w1', userId: 'u1', consentVersion: 'v1', revokedAt: null };

function harness(
  options: {
    row?: Row | null;
    enabled?: boolean;
    setting?: string | null;
    available?: boolean;
    pcm?: Float32Array;
    fail?: { get?: boolean; write?: boolean };
  } = {},
) {
  const calls: string[] = [];
  const state = {
    enabled: options.enabled ?? true,
    setting: options.setting === undefined ? 'allow' : options.setting,
    rows: new Map<string, Row>(),
    available: options.available ?? true,
    pcm: options.pcm ?? oneVoice(),
    written: [] as Array<{ workspaceId: string; profileId: string; userId: string; embedding: number[] }>,
  };
  if (options.row !== null) state.rows.set('p1', options.row ?? ROW);

  const prisma = {
    workspaceSettings: {
      findUnique: vi.fn(async () => (state.setting === null ? null : { voiceProfiles: state.setting })),
    },
    voiceProfile: {
      // The id is the predicate: a row of another profile is not this one.
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => state.rows.get(where.id) ?? null),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        state.rows.delete(where.id);
        calls.push('row');
        return {};
      }),
    },
  };
  const config = { get: (key: string) => (key === 'VOICE_PROFILES_ENABLED' ? state.enabled : undefined) };

  const storage = new StorageService({ get: (key: string) => STORAGE_CONFIG[key] } as never);
  vi.spyOn(storage, 'getObjectBytes').mockImplementation(async (key: string) => {
    if (options.fail?.get) throw new Error(`s3 down for ${key}`);
    calls.push('get');
    return new Uint8Array([1, 2, 3]);
  });
  const purge = vi.spyOn(storage, 'purgePrefix').mockImplementation(async () => {
    calls.push('purge');
  });

  const graph = {
    deleteVoiceProfile: vi.fn(async () => {
      calls.push('vector');
    }),
    ensureVoiceProfiles: vi.fn(async () => {
      calls.push('ensure');
    }),
    writeVoiceProfile: vi.fn(async (workspaceId: string, profileId: string, userId: string, embedding: number[]) => {
      if (options.fail?.write) throw new Error('arcade down');
      calls.push('write');
      state.written.push({ workspaceId, profileId, userId, embedding });
    }),
  };

  const embedding = {
    available: vi.fn(() => state.available),
    decode: vi.fn(async () => state.pcm),
    // A two-axis vector built from the input, so a test controls the half-to-half
    // cosine by choosing the PCM: the same direction on both halves, or a
    // quarter turn between them.
    embed: vi.fn(async (pcm: Float32Array) => {
      calls.push('embed');
      const v = new Float32Array(VOICE_EMBEDDING_DIM);
      v[0] = pcm[0] ?? 0;
      v[1] = pcm[pcm.length - 1] ?? 0;
      return v;
    }),
  };
  const audit = {
    record: vi.fn(async (_entry: Record<string, unknown>) => {
      calls.push('audit');
    }),
  };

  const processor = new VoiceProcessor(prisma as never, config as never, storage, graph as never, embedding as never, audit as never);
  return { processor, calls, state, prisma, storage, purge, graph, embedding, audit };
}

describe('a job with nothing to embed', () => {
  it('returns for a profile whose row no longer exists, before reading any gate or object', async () => {
    const h = harness({ row: null });
    await expect(h.processor.process(JOB)).resolves.toBeUndefined();
    expect(h.prisma.workspaceSettings.findUnique).not.toHaveBeenCalled();
    expect(h.storage.getObjectBytes).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
  });

  it('returns for a withdrawn consent: a revoked row is the record, not a profile', async () => {
    const h = harness({ row: { ...ROW, revokedAt: new Date('2026-12-02T09:00:00Z') } });
    await expect(h.processor.process(JOB)).resolves.toBeUndefined();
    expect(h.calls).toEqual([]);
  });
});

describe('the gates are read again on execution (#1557)', () => {
  it.each([
    ['the platform ceiling is off', { enabled: false }],
    ['the workspace has no settings row', { setting: null }],
    ['the workspace setting is not allow', { setting: 'on' }],
  ])('voids the enrollment when %s: vector, every sample version, then the row', async (_why, options) => {
    const h = harness(options);
    await expect(h.processor.process(JOB)).resolves.toBeUndefined();
    expect(h.calls).toEqual(['vector', 'purge', 'row']);
    expect(h.graph.deleteVoiceProfile).toHaveBeenCalledWith('p1', 'w1');
    expect(h.purge).toHaveBeenCalledWith('workspaces/w1/voice/u1/p1.');
    expect(h.state.rows.size).toBe(0);
    // Nothing was decoded, embedded, written or audited: the enrollment never happened.
    expect(h.storage.getObjectBytes).not.toHaveBeenCalled();
    expect(h.embedding.embed).not.toHaveBeenCalled();
    expect(h.graph.writeVoiceProfile).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });
});

describe('a failure leaves the row and the sample for the retry', () => {
  it('throws when the artifact is not on disk, before touching storage or the graph', async () => {
    const h = harness({ available: false });
    await expect(h.processor.process(JOB)).rejects.toThrow(/artifact is not available/);
    expect(h.state.rows.size).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.graph.writeVoiceProfile).not.toHaveBeenCalled();
  });

  it('throws when the sample cannot be read, deleting nothing', async () => {
    const h = harness({ fail: { get: true } });
    await expect(h.processor.process(JOB)).rejects.toThrow(/s3 down/);
    expect(h.state.rows.size).toBe(1);
    expect(h.graph.deleteVoiceProfile).not.toHaveBeenCalled();
    expect(h.graph.writeVoiceProfile).not.toHaveBeenCalled();
    expect(h.purge).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('throws when the vector write fails, keeping the sample so the retry can embed it again', async () => {
    const h = harness({ fail: { write: true } });
    await expect(h.processor.process(JOB)).rejects.toThrow(/arcade down/);
    expect(h.state.rows.size).toBe(1);
    // The replace (delete then create, inside `writeVoiceProfile`) never ran, so
    // the profile has no vector — never a vector nobody owns — and the sample is
    // still there for the retry.
    expect(h.calls).toEqual(['get', 'embed', 'embed', 'embed', 'ensure']);
    expect(h.purge).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });
});

describe('a sample whose halves disagree is refused (#1557)', () => {
  it('deletes the row and the sample, writes no vector and audits no enrollment', async () => {
    const h = harness({ pcm: twoVoices() });
    await expect(h.processor.process(JOB)).resolves.toBeUndefined();
    // The halves point in opposite directions (cosine -1), far below the floor.
    expect(h.calls).toEqual(['get', 'embed', 'embed', 'vector', 'purge', 'row']);
    expect(h.state.rows.size).toBe(0);
    expect(h.graph.writeVoiceProfile).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });
});

describe('the one successful path', () => {
  it('embeds the whole sample, bootstraps the type, writes one 192-d vertex, purges every version and audits it', async () => {
    const h = harness();
    await expect(h.processor.process(JOB)).resolves.toBeUndefined();

    // The object the job names, not one the processor guessed.
    expect(h.storage.getObjectBytes).toHaveBeenCalledWith('workspaces/w1/voice/u1/p1.wav');
    // Bootstrap before the first write; purge after it; audit last.
    expect(h.calls).toEqual(['get', 'embed', 'embed', 'embed', 'ensure', 'write', 'purge', 'audit']);
    expect(h.graph.ensureVoiceProfiles.mock.invocationCallOrder[0]!).toBeLessThan(h.graph.writeVoiceProfile.mock.invocationCallOrder[0]!);

    expect(h.graph.writeVoiceProfile).toHaveBeenCalledTimes(1);
    const [workspaceId, profileId, userId, embedding] = h.graph.writeVoiceProfile.mock.calls[0]!;
    expect([workspaceId, profileId, userId]).toEqual(['w1', 'p1', 'u1']);
    expect(embedding).toHaveLength(VOICE_EMBEDDING_DIM);
    expect(embedding.every((v) => Number.isFinite(v))).toBe(true);

    expect(h.purge).toHaveBeenCalledWith('workspaces/w1/voice/u1/p1.');
    expect(h.state.rows.size).toBe(1);

    expect(h.audit.record).toHaveBeenCalledTimes(1);
    const entry = h.audit.record.mock.calls[0]![0] as Record<string, unknown>;
    expect(entry).toMatchObject({ workspaceId: 'w1', actor: 'u1', action: 'voice.enrolled', target: 'u1', ok: true });
    // The version and nothing a reader could compare voices with — the whole
    // row is checked, not only `params`, so a vector in another field fails too.
    expect(entry.params).toEqual({ consentVersion: 'v1' });
    expect(JSON.stringify(entry)).not.toMatch(/embedding|vector|sample|p1\.|wav/i);
  });
});

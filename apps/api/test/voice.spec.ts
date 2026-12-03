import { RequestMethod } from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { ACCESS_META, SESSION_ONLY_META } from '../src/auth/access.decorator.js';
import type { Principal } from '../src/auth/principal.js';
import { StorageService } from '../src/storage/storage.service.js';
import { VoiceController } from '../src/voice/voice.controller.js';
import { VOICE_CONSENT_VERSION, VOICE_EMBEDDING_DIM, VOICE_EMBEDDING_MODEL } from '../src/voice/voice.constants.js';
import { VoiceProfileService } from '../src/voice/voice.service.js';

/**
 * Voice enrollment (#1403, docs/features/89 § Consent), the API half.
 *
 * What is pinned here, rather than the plumbing: the three gates are read on
 * execution and fail closed to a bare 404; the person's id comes from the
 * principal and never from a request field (the admin boundary is the absence of
 * that parameter); a refusal before the upsert writes nothing at all; the row,
 * the object and the job are one act; a re-enroll updates the one row and clears
 * the withdrawal; and both delete shapes purge the vector and every version of
 * the sample before they touch the row.
 *
 * The fakes reimplement the predicate under test — `findUnique` applies the
 * `(workspaceId, userId)` pair — so "another workspace does not leak" is proved
 * by the lookup the service actually asks for, not by a fixture returning itself.
 */

const session = { userId: 'u1', locale: 'en', savedLocale: 'en', mode: 'session', isAdmin: false } as Principal;

const sample = { buffer: Buffer.from([1, 2, 3]), size: 3, originalname: 'take.wav', mimetype: 'audio/wav' };

type ProfileRow = {
  id: string;
  workspaceId: string;
  userId: string;
  model: string;
  dimension: number;
  sampleCount: number;
  consentVersion: string;
  consentedAt: Date;
  revokedAt: Date | null;
};

function row(over: Partial<ProfileRow> & Pick<ProfileRow, 'id' | 'workspaceId' | 'userId'>): ProfileRow {
  return {
    model: VOICE_EMBEDDING_MODEL,
    dimension: VOICE_EMBEDDING_DIM,
    sampleCount: 1,
    consentVersion: VOICE_CONSENT_VERSION,
    consentedAt: new Date('2026-12-01T10:00:00Z'),
    revokedAt: null,
    ...over,
  };
}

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

function harness(
  options: { enabled?: boolean; settings?: { voiceProfiles: string | null } | null; rows?: ProfileRow[]; model?: boolean } = {},
) {
  const calls: string[] = [];
  const state = {
    enabled: options.enabled ?? true,
    settings: options.settings === undefined ? { voiceProfiles: 'allow' as string | null } : options.settings,
    rows: [...(options.rows ?? [])],
    model: options.model ?? true,
  };

  const prisma = {
    workspaceSettings: {
      findUnique: vi.fn(async () => (state.settings === null ? null : { voiceProfiles: state.settings.voiceProfiles })),
    },
    voiceProfile: {
      // The pair is the whole predicate: a row of another workspace, or of another person, is not this profile.
      findUnique: vi.fn(async ({ where }: { where: { workspaceId_userId: { workspaceId: string; userId: string } } }) => {
        const { workspaceId, userId } = where.workspaceId_userId;
        const found = state.rows.find((r) => r.workspaceId === workspaceId && r.userId === userId);
        return found
          ? { id: found.id, sampleCount: found.sampleCount, consentedAt: found.consentedAt, revokedAt: found.revokedAt }
          : null;
      }),
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { workspaceId_userId: { workspaceId: string; userId: string } };
          create: Omit<ProfileRow, 'id' | 'revokedAt'>;
          update: Omit<ProfileRow, 'id' | 'workspaceId' | 'userId'>;
        }) => {
          const { workspaceId, userId } = where.workspaceId_userId;
          calls.push('upsert');
          let found = state.rows.find((r) => r.workspaceId === workspaceId && r.userId === userId);
          if (found) Object.assign(found, update);
          else {
            found = { ...create, id: `profile-${state.rows.length + 1}`, revokedAt: null };
            state.rows.push(found);
          }
          return { id: found.id, sampleCount: found.sampleCount, consentedAt: found.consentedAt, revokedAt: found.revokedAt };
        },
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { revokedAt: Date } }) => {
        const found = state.rows.find((r) => r.id === where.id)!;
        Object.assign(found, data);
        calls.push('row');
        return found;
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        state.rows = state.rows.filter((r) => r.id !== where.id);
        calls.push('row');
        return {};
      }),
    },
  };

  const config = { get: (key: string) => (key === 'VOICE_PROFILES_ENABLED' ? state.enabled : undefined) };

  const graph = {
    deleteVoiceProfile: vi.fn(async () => {
      calls.push('vector');
    }),
  };
  const producer = {
    enqueue: vi.fn(async () => {
      calls.push('job');
    }),
  };
  const quality = { inspect: vi.fn(async () => null as string | null) };
  const audit = { record: vi.fn() };
  // The 503 is a file check; nothing here loads the native runtime.
  const embedding = { available: vi.fn(() => state.model) };

  // Real StorageService for the key layout; its two I/O methods are what a spec replaces.
  const storage = new StorageService({ get: (key: string) => STORAGE_CONFIG[key] } as never);
  const put = vi.spyOn(storage, 'putObjectBytes').mockImplementation(async () => {
    calls.push('object');
  });
  const purge = vi.spyOn(storage, 'purgePrefix').mockImplementation(async () => {
    calls.push('sample');
  });

  const service = new VoiceProfileService(
    prisma as never,
    config as never,
    graph as never,
    storage,
    producer as never,
    quality as never,
    audit as never,
    embedding as never,
  );
  return {
    service,
    controller: new VoiceController(service),
    prisma,
    state,
    calls,
    put,
    purge,
    graph,
    producer,
    quality,
    audit,
    embedding,
    storage,
  };
}

describe('the voice profile routes', () => {
  it('declare one person-scoped group: viewer on the query, session-only, POST and GET typed, DELETE 204', () => {
    expect(Reflect.getMetadata(PATH_METADATA, VoiceController)).toBe('v1/me/voice-profile');
    for (const handler of ['get', 'enroll', 'remove'] as const) {
      const fn = VoiceController.prototype[handler] as object;
      expect(Reflect.getMetadata(ACCESS_META, fn)).toEqual({ role: 'viewer', source: 'query', operator: false });
      expect(Reflect.getMetadata(SESSION_ONLY_META, fn)).toBe(true);
    }
    expect(Reflect.getMetadata(METHOD_METADATA, VoiceController.prototype.get as object)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(METHOD_METADATA, VoiceController.prototype.enroll as object)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(METHOD_METADATA, VoiceController.prototype.remove as object)).toBe(RequestMethod.DELETE);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, VoiceController.prototype.remove as object)).toBe(204);
  });
});

describe('the gates', () => {
  const closed = [
    ['the platform ceiling is off', { enabled: false }],
    ['the workspace has no settings row', { settings: null }],
    ['the workspace setting is neither null nor allow', { settings: { voiceProfiles: 'on' } }],
  ] as const;

  it.each(closed)('answer a bare 404 on all three routes when %s', async (_why, options) => {
    const h = harness(options);
    // All three, with the bare body the notes routes answer: the feature is not even confirmed.
    const answers = [
      await h.controller.get(session, { workspaceId: 'w1' }).catch((e: unknown) => e),
      await h.controller.enroll(session, { workspaceId: 'w1' }, { consentVersion: 'v1' }, sample).catch((e: unknown) => e),
      await h.controller.remove(session, { workspaceId: 'w1' }).catch((e: unknown) => e),
    ];
    for (const error of answers) {
      expect(error).toBeInstanceOf(NotFoundException);
      expect((error as NotFoundException).getResponse()).toEqual({ message: 'Not Found', statusCode: 404 });
    }
    // The refusal is the route not existing, not a write that then rolled back: no row
    // written or moved, no vector, no sample version, no job, no audit row.
    expect(h.prisma.voiceProfile.upsert).not.toHaveBeenCalled();
    expect(h.prisma.voiceProfile.update).not.toHaveBeenCalled();
    expect(h.prisma.voiceProfile.delete).not.toHaveBeenCalled();
    expect(h.graph.deleteVoiceProfile).not.toHaveBeenCalled();
    expect(h.purge).not.toHaveBeenCalled();
    expect(h.put).not.toHaveBeenCalled();
    expect(h.producer.enqueue).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });
});

describe('GET', () => {
  it('answers the not-enrolled state for a person with no row, with the deployed consent version', async () => {
    const h = harness();
    await expect(h.controller.get(session, { workspaceId: 'w1' })).resolves.toEqual({
      profile: { enrolled: false, consentVersion: VOICE_CONSENT_VERSION, sampleCount: 0, consentedAt: null, revokedAt: null },
    });
  });

  it('answers an enrolled row, and a withdrawn one as not enrolled with the date it happened', async () => {
    const enrolled = harness({ rows: [row({ id: 'p1', workspaceId: 'w1', userId: 'u1' })] });
    await expect(enrolled.controller.get(session, { workspaceId: 'w1' })).resolves.toEqual({
      profile: {
        enrolled: true,
        consentVersion: VOICE_CONSENT_VERSION,
        sampleCount: 1,
        consentedAt: '2026-12-01T10:00:00.000Z',
        revokedAt: null,
      },
    });

    const revoked = harness({ rows: [row({ id: 'p1', workspaceId: 'w1', userId: 'u1', revokedAt: new Date('2026-12-02T09:00:00Z') })] });
    await expect(revoked.controller.get(session, { workspaceId: 'w1' })).resolves.toEqual({
      profile: {
        enrolled: false,
        consentVersion: VOICE_CONSENT_VERSION,
        sampleCount: 1,
        consentedAt: '2026-12-01T10:00:00.000Z',
        revokedAt: '2026-12-02T09:00:00.000Z',
      },
    });
  });

  it("never answers another workspace's or another person's row, and a smuggled userId reaches nothing", async () => {
    const h = harness({
      rows: [
        row({ id: 'p1', workspaceId: 'w2', userId: 'u1' }),
        row({ id: 'p2', workspaceId: 'w1', userId: 'u2' }),
      ],
    });
    await expect(h.controller.get(session, { workspaceId: 'w1' })).resolves.toMatchObject({ profile: { enrolled: false } });
    // There is no field a request could name to read somebody else's profile.
    await expect(
      h.controller.get(session, { workspaceId: 'w1', userId: 'u2' } as never),
    ).resolves.toMatchObject({ profile: { enrolled: false } });
    expect(h.prisma.voiceProfile.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId_userId: { workspaceId: 'w1', userId: 'u1' } } }),
    );
  });

  it('carries no embedding: the state is exactly the five fields the contract names', async () => {
    const h = harness({ rows: [row({ id: 'p1', workspaceId: 'w1', userId: 'u1' })] });
    const { profile } = await h.controller.get(session, { workspaceId: 'w1' });
    expect(Object.keys(profile).sort()).toEqual(['consentVersion', 'consentedAt', 'enrolled', 'revokedAt', 'sampleCount']);
  });
});

describe('POST', () => {
  it('refuses a consent version that is not the deployed one with 409 and writes nothing', async () => {
    const h = harness();
    const error = await h.controller
      .enroll(session, { workspaceId: 'w1' }, { consentVersion: 'v0' }, sample)
      .catch((e: unknown) => e);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect((error as ConflictException).getResponse()).toMatchObject({ statusCode: 409, reason: 'consent-version' });
    // A field that never arrived is not a 400: the screen must be able to render the reason.
    const missing = await h.controller.enroll(session, { workspaceId: 'w1' }, {}, sample).catch((e: unknown) => e);
    expect((missing as ConflictException).getStatus()).toBe(409);
    expect((missing as ConflictException).getResponse()).toMatchObject({ statusCode: 409, reason: 'consent-version' });
    expect(h.quality.inspect).not.toHaveBeenCalled();
    expect(h.prisma.voiceProfile.upsert).not.toHaveBeenCalled();
    expect(h.put).not.toHaveBeenCalled();
    expect(h.producer.enqueue).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('refuses a request with no file with 400 sample-missing, before any quality work', async () => {
    const h = harness();
    const error = await h.controller.enroll(session, { workspaceId: 'w1' }, { consentVersion: 'v1' }, undefined).catch((e: unknown) => e);
    expect((error as BadRequestException).getStatus()).toBe(400);
    expect((error as BadRequestException).getResponse()).toMatchObject({ statusCode: 400, reason: 'sample-missing' });
    expect(h.quality.inspect).not.toHaveBeenCalled();
  });

  it.each(['sample-too-short', 'sample-too-long', 'sample-silent', 'sample-clipped', 'sample-unreadable'])(
    'refuses a sample that fails a check (%s) with 422 and writes nothing',
    async (reason) => {
      const h = harness();
      h.quality.inspect.mockResolvedValueOnce(reason);
      const error = await h.controller.enroll(session, { workspaceId: 'w1' }, { consentVersion: 'v1' }, sample).catch((e: unknown) => e);
      expect((error as UnprocessableEntityException).getStatus()).toBe(422);
      expect((error as UnprocessableEntityException).getResponse()).toMatchObject({ statusCode: 422, reason });
      expect(h.prisma.voiceProfile.upsert).not.toHaveBeenCalled();
      expect(h.put).not.toHaveBeenCalled();
      expect(h.producer.enqueue).not.toHaveBeenCalled();
      expect(h.audit.record).not.toHaveBeenCalled();
    },
  );

  it('writes one row, one object and one job, then audits the consent', async () => {
    const h = harness();
    const answer = await h.controller.enroll(session, { workspaceId: 'w1' }, { consentVersion: 'v1' }, sample);

    expect(h.prisma.voiceProfile.upsert).toHaveBeenCalledWith({
      where: { workspaceId_userId: { workspaceId: 'w1', userId: 'u1' } },
      create: {
        workspaceId: 'w1',
        userId: 'u1',
        model: VOICE_EMBEDDING_MODEL,
        dimension: VOICE_EMBEDDING_DIM,
        sampleCount: 1,
        consentVersion: 'v1',
        consentedAt: expect.any(Date),
      },
      update: {
        model: VOICE_EMBEDDING_MODEL,
        dimension: VOICE_EMBEDDING_DIM,
        sampleCount: 1,
        consentVersion: 'v1',
        consentedAt: expect.any(Date),
        revokedAt: null,
      },
      select: { id: true, sampleCount: true, consentedAt: true, revokedAt: true },
    });
    expect(h.prisma.voiceProfile.upsert).toHaveBeenCalledTimes(1);
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(h.put).toHaveBeenCalledWith('workspaces/w1/voice/u1/profile-1.wav', sample.buffer, 'audio/wav');
    expect(h.producer.enqueue).toHaveBeenCalledTimes(1);
    expect(h.producer.enqueue).toHaveBeenCalledWith('profile-1', 'workspaces/w1/voice/u1/profile-1.wav');
    expect(h.audit.record).toHaveBeenCalledTimes(1);
    expect(answer.profile).toMatchObject({ enrolled: true, sampleCount: 1, revokedAt: null });

    const entry = h.audit.record.mock.calls[0]![0] as Record<string, unknown>;
    expect(entry).toMatchObject({ workspaceId: 'w1', actor: 'u1', action: 'voice.consent', target: 'u1', ok: true });
    // The version and nothing a reader could compare voices with.
    expect(entry.params).toEqual({ consentVersion: 'v1' });
  });

  it('re-enrolls in place: the same row, the withdrawal cleared, never a second row', async () => {
    const h = harness({ rows: [row({ id: 'p1', workspaceId: 'w1', userId: 'u1', revokedAt: new Date('2026-12-02T09:00:00Z') })] });
    const answer = await h.controller.enroll(session, { workspaceId: 'w1' }, { consentVersion: 'v1' }, sample);
    expect(h.state.rows).toHaveLength(1);
    expect(h.state.rows[0]).toMatchObject({ id: 'p1', revokedAt: null, sampleCount: 1 });
    expect(answer.profile).toMatchObject({ enrolled: true, revokedAt: null, sampleCount: 1 });
  });

  it.each([
    ['the object write', (h: ReturnType<typeof harness>) => h.put.mockRejectedValueOnce(new Error('s3 down'))],
    ['the enqueue', (h: ReturnType<typeof harness>) => h.producer.enqueue.mockRejectedValueOnce(new Error('redis down'))],
  ])('removes the row it just wrote when %s fails, and audits nothing', async (_what, breakIt) => {
    const h = harness();
    breakIt(h);
    await expect(h.controller.enroll(session, { workspaceId: 'w1' }, { consentVersion: 'v1' }, sample)).rejects.toThrow(/down/);
    // A profile nobody will embed must not read as enrolled.
    expect(h.state.rows).toEqual([]);
    expect(h.prisma.voiceProfile.delete).toHaveBeenCalledWith({ where: { id: 'profile-1' } });
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('takes the object type from the upload, and the extension from its name', async () => {
    const h = harness();
    await h.controller.enroll(session, { workspaceId: 'w1' }, { consentVersion: 'v1' }, { ...sample, originalname: 'TAKE.M4A', mimetype: 'audio/mp4' });
    expect(h.put).toHaveBeenCalledWith('workspaces/w1/voice/u1/profile-1.m4a', sample.buffer, 'audio/mp4');
    // The job names the object the route actually wrote, so the worker never has
    // to guess the extension the row deliberately does not carry.
    expect(h.producer.enqueue).toHaveBeenCalledWith('profile-1', 'workspaces/w1/voice/u1/profile-1.m4a');
  });
});

describe('POST: the model gate (#1557)', () => {
  it('refuses with 503 model-unavailable when the artifact is absent, writing nothing and probing no audio', async () => {
    const h = harness({ model: false });
    const error = await h.controller
      .enroll(session, { workspaceId: 'w1' }, { consentVersion: 'v1' }, sample)
      .catch((e: unknown) => e);
    expect((error as ServiceUnavailableException).getStatus()).toBe(503);
    expect((error as ServiceUnavailableException).getResponse()).toMatchObject({ statusCode: 503, reason: 'model-unavailable' });
    expect(h.embedding.available).toHaveBeenCalledTimes(1);
    // A refusal writes nothing — no row, no object, no job, no audit…
    expect(h.prisma.voiceProfile.upsert).not.toHaveBeenCalled();
    expect(h.put).not.toHaveBeenCalled();
    expect(h.producer.enqueue).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
    // …and there is no point probing 30 s of audio for a model that cannot run.
    expect(h.quality.inspect).not.toHaveBeenCalled();
  });

  it('answers the consent version first, so a stale opt-in is still a 409 and never a 503', async () => {
    const h = harness({ model: false });
    const error = await h.controller.enroll(session, { workspaceId: 'w1' }, { consentVersion: 'v0' }, sample).catch((e: unknown) => e);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect(h.embedding.available).not.toHaveBeenCalled();
  });

  it('answers the model before the missing file: 503, not 400, when both would fail', async () => {
    const h = harness({ model: false });
    const error = await h.controller.enroll(session, { workspaceId: 'w1' }, { consentVersion: 'v1' }, undefined).catch((e: unknown) => e);
    expect((error as ServiceUnavailableException).getStatus()).toBe(503);
    expect((error as ServiceUnavailableException).getResponse()).toMatchObject({ reason: 'model-unavailable' });
  });

  it('answers a closed gate before the model, so the feature stays invisible when it is off', async () => {
    const h = harness({ enabled: false, model: false });
    const error = await h.controller.enroll(session, { workspaceId: 'w1' }, { consentVersion: 'v1' }, sample).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotFoundException);
    expect(h.embedding.available).not.toHaveBeenCalled();
  });
});

describe('DELETE', () => {
  it('withdraws: the vector and every version of the sample go, the row stays with revokedAt', async () => {
    const h = harness({ rows: [row({ id: 'p1', workspaceId: 'w1', userId: 'u1' })] });
    await h.controller.remove(session, { workspaceId: 'w1', mode: 'withdraw' });

    expect(h.calls).toEqual(['vector', 'sample', 'row']);
    expect(h.graph.deleteVoiceProfile).toHaveBeenCalledWith('p1', 'w1');
    expect(h.purge).toHaveBeenCalledWith('workspaces/w1/voice/u1/p1.');
    expect(h.state.rows).toHaveLength(1);
    expect(h.state.rows[0]!.revokedAt).toBeInstanceOf(Date);
    expect(h.prisma.voiceProfile.delete).not.toHaveBeenCalled();
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'w1', actor: 'u1', action: 'voice.revoked', target: 'u1', ok: true, params: { mode: 'withdraw' } }),
    );
  });

  it('deletes: the same order, then the row itself', async () => {
    const h = harness({ rows: [row({ id: 'p1', workspaceId: 'w1', userId: 'u1' })] });
    await h.controller.remove(session, { workspaceId: 'w1' });
    expect(h.calls).toEqual(['vector', 'sample', 'row']);
    expect(h.graph.deleteVoiceProfile).toHaveBeenCalledWith('p1', 'w1');
    expect(h.purge).toHaveBeenCalledWith('workspaces/w1/voice/u1/p1.');
    expect(h.state.rows).toEqual([]);
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'voice.revoked', params: { mode: 'delete' } }),
    );
  });

  it('answers 404 for a profile that does not exist, and purges nothing', async () => {
    const h = harness();
    await expect(h.controller.remove(session, { workspaceId: 'w1' })).rejects.toBeInstanceOf(NotFoundException);
    expect(h.graph.deleteVoiceProfile).not.toHaveBeenCalled();
    expect(h.purge).not.toHaveBeenCalled();
  });
});

describe('removeForMember', () => {
  it('takes that workspace’s profile only, and leaves the same person’s profile elsewhere', async () => {
    const h = harness({
      rows: [
        row({ id: 'p1', workspaceId: 'w1', userId: 'u1' }),
        row({ id: 'p2', workspaceId: 'w2', userId: 'u1' }),
      ],
    });
    await expect(h.service.removeForMember('w1', 'u1')).resolves.toBe(true);
    expect(h.calls).toEqual(['vector', 'sample', 'row']);
    expect(h.graph.deleteVoiceProfile).toHaveBeenCalledWith('p1', 'w1');
    expect(h.purge).toHaveBeenCalledWith('workspaces/w1/voice/u1/p1.');
    expect(h.state.rows).toEqual([expect.objectContaining({ id: 'p2', workspaceId: 'w2' })]);
  });

  it('is a no-op for a person with no profile in that workspace', async () => {
    const h = harness({ rows: [row({ id: 'p2', workspaceId: 'w2', userId: 'u1' })] });
    await expect(h.service.removeForMember('w1', 'u1')).resolves.toBe(false);
    expect(h.graph.deleteVoiceProfile).not.toHaveBeenCalled();
    expect(h.purge).not.toHaveBeenCalled();
  });
});

describe('StorageService.voiceSampleKey', () => {
  it('files one object per profile under the workspace prefix, so a teardown purges it and a re-enroll overwrites', () => {
    const storage = new StorageService({ get: (key: string) => STORAGE_CONFIG[key] } as never);
    expect(storage.voiceSampleKey('w1', 'u1', 'p1', 'wav')).toBe('workspaces/w1/voice/u1/p1.wav');
    expect(storage.voiceSamplePrefix('w1', 'u1', 'p1')).toBe('workspaces/w1/voice/u1/p1.');
    // Every segment is interpolated: two workspaces, two people and two profiles never share an object.
    expect(storage.voiceSampleKey('w2', 'u2', 'p2', 'm4a')).toBe('workspaces/w2/voice/u2/p2.m4a');
    expect(storage.voiceSamplePrefix('w2', 'u2', 'p2')).toBe('workspaces/w2/voice/u2/p2.');
  });
});

import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it, vi } from 'vitest';
import { ACCESS_META } from '../src/auth/access.decorator.js';
import type { Principal } from '../src/auth/principal.js';
import { UpdateVoiceSettingsDto } from '../src/voice/dto/voice-settings.dto.js';
import { VoiceSettingsController } from '../src/voice/voice-settings.controller.js';
import { VoiceSettingsService } from '../src/voice/voice-settings.service.js';

/**
 * The workspace's voice switch (#1403, docs/features/89 § Consent), the admin
 * half.
 *
 * What is pinned here, rather than the plumbing: the count is this workspace's
 * **active** consents (a revoked row and another workspace's row are not
 * enrolled); the read answers with the ceiling off, where the person's routes
 * 404, so the screen can name the cause; the write refuses 409 `ceiling-off`;
 * the audit row exists only when the value moved; `enabled` is the composition
 * of the ceiling and the stored policy; and both handlers are `admin` over the
 * workspace param, which is the whole admin boundary.
 *
 * The fakes reimplement the predicates under test — `count` applies
 * `workspaceId` and `revokedAt` itself — so "the two active rows" is proved by
 * the query the service actually asks for, not by a fixture returning a
 * constant.
 */

const session = { userId: 'u1', locale: 'en', savedLocale: 'en', mode: 'session', isAdmin: false } as Principal;

type Row = { workspaceId: string; userId: string; revokedAt: Date | null };

function harness(
  options: { ceiling?: boolean; stored?: { voiceProfiles: string | null } | null; rows?: Row[] } = {},
) {
  const state = {
    ceiling: options.ceiling ?? true,
    // A workspace with no settings row is off; `{ voiceProfiles: null }` is an explicit off.
    stored: options.stored === undefined ? null : options.stored,
    rows: [...(options.rows ?? [])],
  };

  const prisma = {
    workspaceSettings: {
      findUnique: vi.fn(async ({ where }: { where: { workspaceId: string } }) =>
        state.stored && where.workspaceId === 'w1' ? { voiceProfiles: state.stored.voiceProfiles } : null,
      ),
      upsert: vi.fn(
        async ({ where, create, update }: { where: { workspaceId: string }; create: { voiceProfiles: string | null }; update: { voiceProfiles: string | null } }) => {
          const next = update ?? create;
          state.stored = { voiceProfiles: next.voiceProfiles };
          return { workspaceId: where.workspaceId };
        },
      ),
    },
    voiceProfile: {
      // The whole predicate: the workspace and `revokedAt: null`, never a constant.
      count: vi.fn(async ({ where }: { where: { workspaceId: string; revokedAt?: null } }) =>
        state.rows.filter(
          (r) => r.workspaceId === where.workspaceId && (!('revokedAt' in where) || r.revokedAt === null),
        ).length,
      ),
    },
  };

  const config = { get: (key: string) => (key === 'VOICE_PROFILES_ENABLED' ? state.ceiling : undefined) };
  const audit = { record: vi.fn() };

  const service = new VoiceSettingsService(prisma as never, config as never, audit as never);
  return { service, controller: new VoiceSettingsController(service), prisma, state, audit };
}

describe('the voice settings route pair', () => {
  it('declares one admin-only pair on the workspace itself: GET and PUT under v1/workspaces', () => {
    expect(Reflect.getMetadata(PATH_METADATA, VoiceSettingsController)).toBe('v1/workspaces');
    for (const handler of ['get', 'set'] as const) {
      const fn = VoiceSettingsController.prototype[handler] as object;
      expect(Reflect.getMetadata(ACCESS_META, fn)).toEqual({ role: 'admin', source: 'workspace', operator: false });
    }
    expect(Reflect.getMetadata(METHOD_METADATA, VoiceSettingsController.prototype.get as object)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(METHOD_METADATA, VoiceSettingsController.prototype.set as object)).toBe(RequestMethod.PUT);
    // No feature mark: the voice gates are the env ceiling and the workspace policy.
    expect(Reflect.getMetadata('knowledge:feature', VoiceSettingsController.prototype.get as object)).toBeUndefined();
    expect(Reflect.getMetadata('knowledge:feature', VoiceSettingsController.prototype.set as object)).toBeUndefined();
  });
});

describe('GET', () => {
  it('counts this workspace’s active consents only: a revoked row and another workspace’s row are not enrolled', async () => {
    const h = harness({
      rows: [
        { workspaceId: 'w1', userId: 'u1', revokedAt: null },
        { workspaceId: 'w1', userId: 'u2', revokedAt: null },
        // Withdrawn: the row stays as the consent record and is not enrolled.
        { workspaceId: 'w1', userId: 'u3', revokedAt: new Date('2026-12-02T09:00:00Z') },
        { workspaceId: 'w2', userId: 'u1', revokedAt: null },
      ],
    });
    const answer = await h.controller.get('w1');
    expect(answer.enrolledCount).toBe(2);
    // The query is the proof: both predicates, and nothing a person or a vector could be read from.
    expect(h.prisma.voiceProfile.count).toHaveBeenCalledWith({ where: { workspaceId: 'w1', revokedAt: null } });
  });

  it('answers the stored policy, the ceiling and the effective state; no settings row is off', async () => {
    const on = harness({ stored: { voiceProfiles: 'allow' } });
    await expect(on.controller.get('w1')).resolves.toEqual({
      workspaceId: 'w1',
      voiceProfiles: 'allow',
      ceilingEnabled: true,
      enabled: true,
      enrolledCount: 0,
    });

    const none = harness();
    await expect(none.controller.get('w1')).resolves.toMatchObject({ voiceProfiles: null, enabled: false });
  });

  it('reads any stored value but allow as off, so a drifted row cannot turn the feature on', async () => {
    const h = harness({ stored: { voiceProfiles: 'on' } });
    await expect(h.controller.get('w1')).resolves.toMatchObject({ voiceProfiles: null, enabled: false });
  });

  it('works with the ceiling off and keeps the stored value, so the screen can say why the switch is unavailable', async () => {
    const h = harness({ ceiling: false, stored: { voiceProfiles: 'allow' } });
    await expect(h.controller.get('w1')).resolves.toEqual({
      workspaceId: 'w1',
      voiceProfiles: 'allow',
      ceilingEnabled: false,
      enabled: false,
      enrolledCount: 0,
    });
  });

  it('carries exactly the five contract fields — no person, no vector, no sample key', async () => {
    const h = harness({ stored: { voiceProfiles: 'allow' }, rows: [{ workspaceId: 'w1', userId: 'u1', revokedAt: null }] });
    const answer = await h.controller.get('w1');
    expect(Object.keys(answer).sort()).toEqual(['ceilingEnabled', 'enabled', 'enrolledCount', 'voiceProfiles', 'workspaceId']);
    expect(JSON.stringify(answer)).not.toContain('u1');
  });
});

describe('PUT', () => {
  it("writes 'allow' over null, audits the move and answers the new state", async () => {
    const h = harness();
    const answer = await h.controller.set(session, 'w1', { voiceProfiles: 'allow' });

    expect(h.prisma.workspaceSettings.upsert).toHaveBeenCalledWith({
      where: { workspaceId: 'w1' },
      create: { workspaceId: 'w1', voiceProfiles: 'allow', updatedBy: 'u1' },
      update: { voiceProfiles: 'allow', updatedBy: 'u1' },
    });
    expect(h.audit.record).toHaveBeenCalledTimes(1);
    expect(h.audit.record.mock.calls[0]![0]).toMatchObject({
      workspaceId: 'w1',
      actor: 'u1',
      action: 'workspace.voice_profiles_updated',
      params: { from: null, to: 'allow' },
      target: 'w1',
      ok: true,
    });
    expect(answer).toMatchObject({ voiceProfiles: 'allow', enabled: true });
  });

  it('turns it off with null, and keeps the audit’s from/to honest', async () => {
    const h = harness({ stored: { voiceProfiles: 'allow' }, rows: [{ workspaceId: 'w1', userId: 'u1', revokedAt: null }] });
    const answer = await h.controller.set(session, 'w1', { voiceProfiles: null });

    expect(h.prisma.workspaceSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { voiceProfiles: null, updatedBy: 'u1' } }),
    );
    expect(h.audit.record.mock.calls[0]![0]).toMatchObject({ params: { from: 'allow', to: null } });
    // Off is off: the consent rows stay, they are simply not matched.
    expect(answer).toMatchObject({ voiceProfiles: null, enabled: false, enrolledCount: 1 });
  });

  it('writes nothing and audits nothing when the value did not move', async () => {
    const h = harness({ stored: { voiceProfiles: 'allow' } });
    await expect(h.controller.set(session, 'w1', { voiceProfiles: 'allow' })).resolves.toMatchObject({ voiceProfiles: 'allow' });
    expect(h.prisma.workspaceSettings.upsert).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('refuses 409 ceiling-off with the ceiling off, and writes nothing at all', async () => {
    const h = harness({ ceiling: false, stored: { voiceProfiles: null } });
    const error = await h.controller.set(session, 'w1', { voiceProfiles: 'allow' }).catch((e: unknown) => e);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect((error as ConflictException).getResponse()).toMatchObject({ statusCode: 409, reason: 'ceiling-off' });
    // A bare unit test has no i18n service bound, so `t()` answers the key: the message is the catalogue's, not prose.
    expect((error as ConflictException).getResponse()).toMatchObject({ message: 'error.voice.ceilingOff' });
    expect(h.prisma.workspaceSettings.upsert).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('follows the ceiling in what it answers back: stored allow is still not enabled while the env is off', async () => {
    const h = harness({ stored: { voiceProfiles: 'allow' }, ceiling: false });
    await expect(h.controller.get('w1')).resolves.toMatchObject({ voiceProfiles: 'allow', ceilingEnabled: false, enabled: false });
  });
});

describe('UpdateVoiceSettingsDto', () => {
  const errors = async (body: Record<string, unknown>) =>
    (await validate(plainToInstance(UpdateVoiceSettingsDto, body))).map((e) => e.property);

  it('takes null as a value — turning the switch off is not a missing field', async () => {
    await expect(errors({ voiceProfiles: null })).resolves.toEqual([]);
    await expect(errors({ voiceProfiles: 'allow' })).resolves.toEqual([]);
  });

  it('refuses a typo with a 400 rather than a write that stores nothing anybody reads', async () => {
    await expect(errors({ voiceProfiles: 'on' })).resolves.toEqual(['voiceProfiles']);
    await expect(errors({ voiceProfiles: 'yes' })).resolves.toEqual(['voiceProfiles']);
  });

  it('requires the field: an empty body is a 400, not an implicit off', async () => {
    await expect(errors({})).resolves.toEqual(['voiceProfiles']);
  });
});

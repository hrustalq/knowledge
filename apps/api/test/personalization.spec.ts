import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { AnswerConsentService } from '../src/auth/answer-consent.service.js';
import { eraseListedAnswer, listedAnswers } from '../src/auth/personalization-answers.js';
import { personalProfile } from '../src/auth/personalization.dto.js';
import { PersonalizationService } from '../src/auth/personalization.service.js';
import type { Principal } from '../src/auth/principal.js';

const viewer = { userId: 'me' } as Principal;
const choice = { capabilityId: 'git-remote', interest: 'later' };
const rating = { domain: 'git', level: 'new' };

describe('private answers (#2029)', () => {
  const createManyAndReturn = vi.fn().mockResolvedValue([{ revision: 'new' }]);
  const service = new PersonalizationService({
    $transaction(fn: (tx: unknown) => unknown) { return fn(this); },
    personalProfile: { createManyAndReturn },
    workspacePersonalization: { createManyAndReturn },
  } as never);

  it('rejects foreign scopes, authority, sharing and malformed values before writing', async () => {
    createManyAndReturn.mockClear();
    for (const body of [
      null, [], JSON.parse('{"__proto__":{"isAdmin":true}}'), { userId: 'them' }, { workspaceId: 'other' }, { projectId: 'project' },
      { isAdmin: true }, { role: 'admin' }, { trustedOperator: true }, { audience: 'workspace' },
      { registration: 'open' }, { defaultMembership: { role: 'admin' } }, { blueprintId: 'project' },
      { disabledFeatures: [] }, { goals: ['research', 'research'] }, { goals: ['unknown'] },
      { responsibilities: ' ' }, { responsibilities: '\0' }, { responsibilities: 'a'.repeat(501) },
      { preferredMethodology: { name: 'discovery' } },
      { experience: [rating, rating] }, { experience: [{ ...rating, role: 'admin' }] },
      { experience: [{ ...rating, level: 'admin' }] }, { experience: [{ ...rating, domain: 'constructor' }] },
      { interests: [choice, choice] }, { interests: [{ ...choice, interest: 'granted' }] },
      { interests: [{ ...choice, capabilityId: '__proto__' }] }, { interests: [{ ...choice, userId: 'them' }] },
    ]) {
      await expect(service.setProfile(viewer, body)).rejects.toThrow(BadRequestException);
      await expect(service.setWorkspace(viewer, 'here', body)).rejects.toThrow(BadRequestException);
    }
    expect(createManyAndReturn).not.toHaveBeenCalled();
  });

  it('accepts a self-description as text only and refuses personal fields in workspace overrides', async () => {
    const profile = { responsibilities: 'admin', experience: [rating], interests: [choice] };
    await expect(service.setWorkspace(viewer, 'here', profile)).rejects.toThrow(BadRequestException);
    await expect(service.setProfile(viewer, profile)).resolves.toEqual({ body: { scope: 'person', profile }, etag: '"new"' });
    expect(createManyAndReturn).toHaveBeenCalledWith({
      data: { userId: 'me', answers: profile }, skipDuplicates: true, select: { revision: true },
    });
  });
});

describe('personalization answer keys (#2030)', () => {
  it('keeps the ranked selection together and erases individual ratings, interests and text fields', () => {
    const profile = personalProfile.parse({
      responsibilities: 'reviewer', preferredMethodology: 'discovery', goals: ['research', 'other'],
      experience: [rating, { domain: 'writing', level: 'expert' }],
      interests: [choice, { capabilityId: 'api-testing', interest: 'essential' }],
    });
    const all = listedAnswers(profile);
    expect(all).toEqual([
      { key: 'goals', value: ['research', 'other'] },
      { key: 'responsibilities', value: 'reviewer' },
      { key: 'preferredMethodology', value: 'discovery' },
      { key: 'experience.git', value: 'new' },
      { key: 'experience.writing', value: 'expert' },
      { key: 'interests.git-remote', value: 'later' },
      { key: 'interests.api-testing', value: 'essential' },
    ]);
    for (const { key } of all) {
      const edited = structuredClone(profile);
      eraseListedAnswer(edited, key);
      expect(listedAnswers(edited)).toEqual(all.filter(answer => answer.key !== key));
    }
    for (const { key } of all) eraseListedAnswer(profile, key);
    expect(profile).toEqual({});
    expect(listedAnswers({ interests: [], experience: [], goals: [] })).toEqual([]);
  });

  it('refuses a key even at the service reuse boundary before reading answers', async () => {
    const transaction = vi.fn();
    const consent = new AnswerConsentService({ $transaction: transaction } as never, {} as never);
    await expect(consent.reuse({ ...viewer, mode: 'api-key' }, { destination: 'provider' })).rejects.toThrow(ForbiddenException);
    expect(transaction).not.toHaveBeenCalled();
  });
});

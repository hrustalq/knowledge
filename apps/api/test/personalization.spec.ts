import { BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { PersonalizationService } from '../src/auth/personalization.service.js';
import type { Principal } from '../src/auth/principal.js';

const viewer = { userId: 'me' } as Principal;
const choice = { capabilityId: 'git-remote', interest: 'later' };
const rating = { domain: 'git', level: 'new' };

describe('private answers (#2029)', () => {
  const upsert = vi.fn();
  const service = new PersonalizationService({
    personalProfile: { upsert },
    workspacePersonalization: { upsert },
  } as never);

  it('rejects foreign scopes, authority, sharing and malformed values before writing', async () => {
    upsert.mockClear();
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
    expect(upsert).not.toHaveBeenCalled();
  });

  it('accepts a self-description as text only and refuses personal fields in workspace overrides', async () => {
    const profile = { responsibilities: 'admin', experience: [rating], interests: [choice] };
    await expect(service.setWorkspace(viewer, 'here', profile)).rejects.toThrow(BadRequestException);
    await expect(service.setProfile(viewer, profile)).resolves.toEqual({ scope: 'person', profile });
    expect(upsert).toHaveBeenCalledWith({
      where: { userId: 'me' }, create: { userId: 'me', answers: profile }, update: { answers: profile },
    });
  });
});

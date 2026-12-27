import { HttpException, HttpStatus, Injectable, PreconditionFailedException } from '@nestjs/common';
import type { PersonalProfileResponse, WorkspacePersonalizationResponse } from '@knowledge/contracts';
import { etagOf } from '../common/http-cache.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { answers, personalProfile, workspaceOverrides } from './personalization.dto.js';
import { eraseDraftAnswers, erasedKeys, lockFirstAnswerWrite } from './questionnaire-erasure.js';
import type { Principal } from './principal.js';

type Versioned<T> = { body: T; etag: string };

// Even before the first write, GET represents an empty scope. Its tag may
// authorize an insert only. Reset and last-answer erasure keep the row.
function scopeTag(userId: string, workspaceId: string | null, revision?: string): string {
  if (!revision) return etagOf('empty-personalization', userId, workspaceId);
  return `"${revision}"`;
}

function expectedRevision(userId: string, workspaceId: string | null, ifMatch?: string): string | undefined {
  if (ifMatch === undefined || ifMatch === scopeTag(userId, workspaceId)) return undefined;
  // Accept only one exact strong tag. In particular, '*' would bypass the revision check.
  const match = /^"([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})"$/.exec(ifMatch);
  if (!match) throw new PreconditionFailedException(t('error.answerConsentStale'));
  return match[1];
}

function savedTag(saved: { revision: string } | undefined, ifMatch?: string): string {
  if (saved) return `"${saved.revision}"`;
  if (ifMatch === undefined) throw new HttpException(t('error.answerMatchRequired'), HttpStatus.PRECONDITION_REQUIRED);
  throw new PreconditionFailedException(t('error.answerConsentStale'));
}

@Injectable()
export class PersonalizationService {
  constructor(private readonly prisma: PrismaService) {}

  async profile({ userId }: Principal): Promise<Versioned<PersonalProfileResponse>> {
    const row = await this.prisma.personalProfile.findUnique({ where: { userId } });
    return {
      body: { scope: 'person', profile: personalProfile.parse(row?.answers ?? {}) },
      etag: scopeTag(userId, null, row?.revision),
    };
  }

  async setProfile({ userId }: Principal, body: unknown, ifMatch?: string): Promise<Versioned<PersonalProfileResponse>> {
    const profile = answers(personalProfile, body);
    const revision = expectedRevision(userId, null, ifMatch);
    // INSERT ... ON CONFLICT DO NOTHING cannot replace a concurrent first
    // write. UPDATE checks the revision and returns the trigger's new one.
    return this.prisma.$transaction(async tx => {
      const table = tx.personalProfile;
      const before = revision ? await table.findFirst({ where: { userId, revision } }) : null;
      const keys = erasedKeys(personalProfile.parse(before?.answers ?? {}), profile);
      if (!revision && keys === null) await lockFirstAnswerWrite(tx, userId, null);
      const data = { answers: profile };
      const [saved] = revision
        ? await table.updateManyAndReturn({ where: { userId, revision }, data, select: { revision: true } })
        : await table.createManyAndReturn({ data: { userId, ...data }, skipDuplicates: true, select: { revision: true } });
      const etag = savedTag(saved, ifMatch);
      await eraseDraftAnswers(tx, userId, null, keys);
      return { body: { scope: 'person', profile }, etag };
    });
  }

  async workspace({ userId }: Principal, workspaceId: string): Promise<Versioned<WorkspacePersonalizationResponse>> {
    const row = await this.prisma.workspacePersonalization.findUnique({
      where: { userId_workspaceId: { userId, workspaceId } },
    });
    return {
      body: { scope: 'person-in-workspace', workspaceId, overrides: workspaceOverrides.parse(row?.overrides ?? {}) },
      etag: scopeTag(userId, workspaceId, row?.revision),
    };
  }

  async setWorkspace(
    { userId }: Principal,
    workspaceId: string,
    body: unknown,
    ifMatch?: string,
  ): Promise<Versioned<WorkspacePersonalizationResponse>> {
    const overrides = answers(workspaceOverrides, body);
    const revision = expectedRevision(userId, workspaceId, ifMatch);
    return this.prisma.$transaction(async tx => {
      const table = tx.workspacePersonalization;
      const before = revision ? await table.findFirst({ where: { userId, workspaceId, revision } }) : null;
      const keys = erasedKeys(workspaceOverrides.parse(before?.overrides ?? {}), overrides);
      if (!revision && keys === null) await lockFirstAnswerWrite(tx, userId, workspaceId);
      const where = { userId, workspaceId };
      const [saved] = revision
        ? await table.updateManyAndReturn({ where: { ...where, revision }, data: { overrides }, select: { revision: true } })
        : await table.createManyAndReturn({ data: { ...where, overrides }, skipDuplicates: true, select: { revision: true } });
      const etag = savedTag(saved, ifMatch);
      await eraseDraftAnswers(tx, userId, workspaceId, keys);
      return { body: { scope: 'person-in-workspace', workspaceId, overrides }, etag };
    });
  }
}

import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  CAPABILITY_IDS, isOnboardingResource, isProfileText, WORKSPACE_ONBOARDING_LIMITS as limits,
  type WorkspaceOnboardingResponse,
} from '@knowledge/contracts';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CapabilitiesService } from './capabilities.service.js';
import { FeaturesService } from './features.service.js';
import { OnboardingRequestsService } from './onboarding-requests.service.js';
import { answers } from './personalization.dto.js';
import type { Principal } from './principal.js';
import { QuestionnairePublications, unavailableQuestions } from './questionnaire-publication.js';

function localized(max: number) {
  const copy = z.string().max(max).trim().refine(value => !value || isProfileText(value));
  return z.strictObject({ en: copy, ru: copy });
}

// Like the platform working copy, one translation can still be in progress.
const label = localized(limits.label).refine(copy => !!(copy.en || copy.ru));
const additions = z.strictObject({
  welcome: localized(limits.welcome),
  resources: z.array(z.strictObject({
    label, url: z.string().max(limits.url).refine(isOnboardingResource),
  })).max(limits.resources),
  tasks: z.array(z.strictObject({ label, capabilityId: z.enum(CAPABILITY_IDS) })).max(limits.tasks),
  questions: z.array(z.strictObject({ label })).max(limits.questions),
});

export const editWorkspaceOnboarding = z.strictObject({ revision: z.uuid().nullable(), content: additions });

@Injectable()
export class WorkspaceOnboardingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authority: OnboardingRequestsService,
    private readonly publications: QuestionnairePublications,
    private readonly availability: CapabilitiesService,
    private readonly features: FeaturesService,
  ) {}

  private async preview(actor: Principal, workspaceId: string) {
    const capabilities = await this.availability.workspaceOptions(actor, workspaceId);
    const { form } = this.publications.current('person-in-workspace');
    const unavailable = await unavailableQuestions(form, workspaceId, this.features);
    // Only published workspace interests. Never read the platform working copy or an attempt.
    const questions = form.questions.flatMap(q => {
      if (q.type !== 'choice' || unavailable.includes(q.id)) return [];
      return [{ prompt: q.prompt, audience: q.audience, options: q.options.map(option => option.label) }];
    });
    return { capabilities, inherited: { version: form.version, questions } };
  }

  async read(actor: Principal, workspaceId: string): Promise<WorkspaceOnboardingResponse> {
    const row = await this.prisma.workspaceOnboardingDraft.findUnique({
      where: { workspaceId }, select: { revision: true, content: true },
    });
    const draft = row ? editWorkspaceOnboarding.parse(row) : {
      revision: null, content: { welcome: { en: '', ru: '' }, resources: [], tasks: [], questions: [] },
    };
    return { ...draft, ...await this.preview(actor, workspaceId) };
  }

  async save(actor: Principal, workspaceId: string, body: unknown): Promise<WorkspaceOnboardingResponse> {
    const { revision, content } = answers(editWorkspaceOnboarding, body);
    return this.prisma.withTransaction(async () => {
      // Hold the local grant and live workspace through the conditional write.
      await this.authority.lockWorkspaceAdmin(actor, workspaceId);
      await this.authority.lockSession(actor);
      const preview = await this.preview(actor, workspaceId);
      if (content.tasks.some(task => !preview.capabilities.includes(task.capabilityId))) {
        throw new BadRequestException({ message: t('error.validationFailed'), reason: 'unavailable' });
      }
      const data = { revision: randomUUID(), content, updatedBy: actor.userId };
      const drafts = this.prisma.workspaceOnboardingDraft;
      const result = revision === null
        ? await drafts.createMany({ data: [{ workspaceId, ...data }], skipDuplicates: true })
        : await drafts.updateMany({ where: { workspaceId, revision }, data });
      if (!result.count) throw new ConflictException();
      return { revision: data.revision, content, ...preview };
    });
  }
}

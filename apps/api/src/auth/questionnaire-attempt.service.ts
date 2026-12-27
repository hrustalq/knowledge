import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, PreconditionFailedException } from '@nestjs/common';
import type { QuestionnaireAttempt } from '@prisma/client';
import {
  evaluateQuestionnaire, parseQuestionnaireAnswer,
  QUESTIONNAIRE_DEPTHS, QUESTIONNAIRE_STATES, type QuestionnaireAttemptResponse,
  type QuestionnaireAttemptSummary, type QuestionnaireAttemptsResponse, type QuestionnaireState,
} from '@knowledge/contracts';
import { z } from 'zod';
import { t } from '../i18n/t.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { newAccessContext, runInAccessContext } from './access-context.js';
import { AccessService } from './access.service.js';
import { FeaturesService } from './features.service.js';
import { answers } from './personalization.dto.js';
import type { Principal } from './principal.js';
import { declineSetupOffer, deleteAttempt, editAttempt, startAttempt, startPersonalAttempt } from './questionnaire-attempt.dto.js';
import { QuestionnairePublications, readPublication, unavailableQuestions } from './questionnaire-publication.js';

type Context = { workspaceId: string; projectId?: string };
type Owner = { userId: string; workspaceId: string | null; projectId: string | null };
type Event = 'request-approval' | 'approved' | 'apply' | 'succeeded' | 'failed';
type Edit = z.infer<typeof editAttempt>;
type Transition = Partial<Record<Edit['action'] | Event, QuestionnaireState>>;

const editing: Transition = {
  save: 'in-progress', review: 'ready-for-review', skip: 'skipped', 'request-approval': 'awaiting-approval',
};
const transitions: Record<QuestionnaireState, Transition> = {
  'not-started': editing,
  'in-progress': editing,
  'awaiting-approval': { approved: 'in-progress', failed: 'needs-attention' },
  'ready-for-review': { ...editing, apply: 'applying' },
  applying: { succeeded: 'completed', failed: 'needs-attention' },
  'needs-attention': editing,
  completed: {},
  skipped: {},
};

function conflict(reason: 'state' | 'stale'): never {
  throw new ConflictException({ statusCode: 409, message: t('error.attemptConflict'), reason });
}

function missing(): never {
  throw new NotFoundException(t('error.attemptNotFound'));
}

function invalid(): never {
  throw new BadRequestException(t('error.validationFailed'));
}

const summaryFields = { id: true, revision: true, updatedAt: true, state: true } as const;
function summary(row: Pick<QuestionnaireAttempt, keyof typeof summaryFields>): QuestionnaireAttemptSummary {
  return {
    id: row.id, revision: row.revision, updatedAt: row.updatedAt.toISOString(),
    state: z.enum(QUESTIONNAIRE_STATES).parse(row.state),
  };
}

const scopeOf = ({ workspaceId }: Owner) => workspaceId ? 'person-in-workspace' : 'person';
const storedDraft = z.record(z.string(), z.union([z.string(), z.array(z.string())]));

@Injectable()
export class QuestionnaireAttemptService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly publications: QuestionnairePublications,
    private readonly access: AccessService,
    private readonly permissions: PermissionService,
    private readonly features: FeaturesService,
  ) {}

  private async owner(principal: Principal, context?: Context): Promise<Owner> {
    if (principal.mode === 'api-key') throw new ForbiddenException(t('error.auth.sessionRequired'));
    const workspaceId = context?.workspaceId.toLowerCase() ?? null;
    const projectId = context?.projectId?.toLowerCase() ?? null;
    if (workspaceId) {
      await runInAccessContext({ ...newAccessContext(), fresh: true }, async () => {
        await this.access.requireRole(principal, workspaceId, 'viewer');
        if (!projectId) return;
        const project = await this.prisma.project.findFirst({ where: { id: projectId, workspaceId }, select: { id: true } });
        if (!project) missing();
        await this.permissions.requireResource(principal, workspaceId, { type: 'project', id: projectId }, 'viewer', false);
      });
    }
    return { userId: principal.userId, workspaceId, projectId };
  }

  async listPersonal(principal: Principal) {
    const owner = await this.owner(principal);
    const [summaries, decline] = await Promise.all([
      this.summaries(owner),
      this.prisma.personalSetupDecline.findUnique({ where: { userId: owner.userId } }),
    ]);
    return { ...summaries, setupOfferDeclined: !!decline };
  }

  async declineSetup(principal: Principal, body: unknown) {
    const { userId } = await this.owner(principal);
    const { expectedUserId } = answers(declineSetupOffer, body);
    // A stale tab may share a session cookie with a newly signed-in account.
    if (expectedUserId !== userId) throw new PreconditionFailedException(t('error.setupAccountChanged'));
    await this.prisma.personalSetupDecline.createMany({ data: { userId }, skipDuplicates: true });
    return { setupOfferDeclined: true };
  }

  async list(principal: Principal, context: Context) {
    return this.summaries(await this.owner(principal, context));
  }

  private async summaries(where: Owner): Promise<QuestionnaireAttemptsResponse> {
    const rows = await this.prisma.questionnaireAttempt.findMany({
      where, select: summaryFields, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return { attempts: rows.map(summary) };
  }

  async start(principal: Principal, body: unknown, context?: Context, resumeResults = false) {
    const expected = context ? undefined : answers(startPersonalAttempt, body).expectedUserId;
    if (context) answers(startAttempt, body);
    const owner = await this.owner(principal, context);
    if (expected && expected !== owner.userId) throw new PreconditionFailedException(t('error.setupAccountChanged'));
    const row = await this.prisma.$transaction(async tx => {
      // A tombstone cannot pass between creation and workspace teardown.
      if (owner.workspaceId) {
        const live = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM workspaces
          WHERE id = ${owner.workspaceId}::uuid AND deleted_at IS NULL FOR SHARE`;
        if (!live.length) missing();
      }
      const where = { ...owner, state: { notIn: ['completed', 'skipped'] } };
      const table = tx.questionnaireAttempt;
      const open = await table.findFirst({ where });
      if (open) return open;
      if (resumeResults && !owner.workspaceId) {
        // If the last response was lost, show the receipt before offering
        // another setup. A deliberate new start omits resumeResults.
        const latest = await table.findFirst({ where: owner, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
        if (latest?.application && latest.state === 'completed') return latest;
      }
      const release = this.publications.current(scopeOf(owner));
      // ON CONFLICT DO NOTHING on the partial unique index, including NULL
      // contexts. A retry after a lost response returns the winning draft.
      const [created] = await table.createManyAndReturn({
        data: { ...owner, publication: JSON.parse(JSON.stringify(release)) }, skipDuplicates: true,
      });
      return created ?? await table.findFirst({ where }) ?? conflict('stale');
    });
    const attempt = await this.view(row);
    if (owner.workspaceId) return attempt;
    // Read only successful preferences. A newer application can change one
    // setting while leaving another untouched. Reset removes the stored keys.
    const choices = await this.prisma.$queryRaw<{ key: string; value: string }[]>`
      SELECT DISTINCT ON (setting.key) setting.key, setting.value
      FROM questionnaire_attempts q
      CROSS JOIN LATERAL jsonb_each_text(q.application->'display') setting
      WHERE user_id = ${owner.userId}::uuid AND workspace_id IS NULL
        AND setting.key IN ('density', 'guidance')
      ORDER BY setting.key, created_at DESC, id DESC
    `;
    if (choices.length) attempt.setupDisplay = Object.fromEntries(choices.map(({ key, value }) => [key, value]));
    return attempt;
  }

  private async read(owner: Owner, id: string) {
    return await this.prisma.questionnaireAttempt.findFirst({ where: { ...owner, id } }) ?? missing();
  }

  async resume(principal: Principal, id: string, context?: Context) {
    return this.view(await this.read(await this.owner(principal, context), id));
  }

  private async view(row: QuestionnaireAttempt): Promise<QuestionnaireAttemptResponse> {
    const { workspaceId, projectId } = row;
    const { form, quick } = readPublication(row.publication, scopeOf(row));
    const depth = z.enum(QUESTIONNAIRE_DEPTHS).parse(row.depth);
    const draft = storedDraft.parse(row.draft);
    const unavailable = workspaceId ? await runInAccessContext({ ...newAccessContext(), fresh: true }, async () => {
      const local = await this.features.disabled(workspaceId);
      return unavailableQuestions(form, new Set([...this.features.unavailable(), ...local]));
    }) : [];
    const path = { depth, quick, unavailable };
    const result = evaluateQuestionnaire(form, draft, path);
    if (!result.ok) invalid();
    const { active, missing } = result;
    const cursor = row.cursor && active.includes(row.cursor) ? row.cursor : null;
    return { ...summary(row), ...(row.application && { hasActions: true }), workspaceId, projectId, form, ...path, cursor, draft, active, missing };
  }

  edit(principal: Principal, id: string, body: unknown, context?: Context) {
    // z.record silently discards this key before checking its key schema.
    if (body && typeof body === 'object' && 'changes' in body && body.changes && Object.hasOwn(body.changes, '__proto__')) {
      invalid();
    }
    return this.transition(principal, id, answers(editAttempt, body), context);
  }

  // For approval and confirmed execution services only. No HTTP action can
  // claim approval, successful application or even the start of execution.
  advance(principal: Principal, id: string, revision: string, event: Event, context?: Context) {
    return this.transition(principal, id, { action: event, revision }, context);
  }

  private async transition(
    principal: Principal, id: string, input: Edit | { action: Event; revision: string }, context?: Context,
  ) {
    const owner = await this.owner(principal, context);
    const row = await this.read(owner, id);
    if (row.application) conflict('state');
    if (row.revision !== input.revision) conflict('stale');
    const current = await this.view(row);
    const state = transitions[current.state][input.action];
    if (!state) conflict('state');

    const { form, draft } = current;
    const depth = 'depth' in input && input.depth ? input.depth : current.depth;
    if ('changes' in input) {
      for (const [id, raw] of Object.entries(input.changes ?? {})) {
        const question = form.questions.find(q => q.id === id);
        if (!question) invalid();
        if (raw === null) {
          delete draft[id];
          continue;
        }
        // Even edits that became hidden while an autosave was pending must
        // match the pinned question. They never feed the active projection.
        const value = parseQuestionnaireAnswer(question, raw);
        if (value === null) invalid();
        draft[id] = value;
      }
    }
    const result = evaluateQuestionnaire(form, draft, { ...current, depth });
    if (!result.ok) invalid();
    if (state === 'ready-for-review' || state === 'applying') {
      if (depth === 'explore' || result.missing.length) invalid();
    }
    const requested = 'cursor' in input ? input.cursor : undefined;
    if (requested != null && !result.active.includes(requested)) {
      // A policy change can hide the focused question (or its parent) while
      // an autosave is in flight. Keep the valid edit and clear that cursor.
      const pinned = evaluateQuestionnaire(form, draft, { ...current, depth, unavailable: [] });
      if (!pinned.ok || !pinned.active.includes(requested)) invalid();
    }
    let cursor = requested === undefined ? current.cursor : requested;
    if (cursor && !result.active.includes(cursor)) cursor = null;

    const [saved] = await this.prisma.questionnaireAttempt.updateManyAndReturn({
      where: { ...owner, id, revision: input.revision },
      data: { state, depth, cursor, draft }, select: summaryFields,
    });
    if (!saved) conflict('stale');
    return { ...current, ...summary(saved), depth, cursor, draft, active: result.active, missing: result.missing };
  }

  async erase(principal: Principal, id: string, body: unknown, context?: Context) {
    const { revision } = answers(deleteAttempt, body);
    const owner = await this.owner(principal, context);
    const { count } = await this.prisma.questionnaireAttempt.deleteMany({ where: { ...owner, id, revision } });
    if (!count) {
      await this.read(owner, id);
      conflict('stale');
    }
  }
}

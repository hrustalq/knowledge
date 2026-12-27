import { randomUUID } from 'node:crypto';
import { ConflictException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  ANSWER_AUDIENCES, DRAFT_MAPPINGS, DRAFT_QUESTION_TYPES, draftOptionValues, isProfileText,
  type AdminQuestionnaireDraftResponse, type DraftQuestion,
} from '@knowledge/contracts';
import { BUILTIN_QUESTIONNAIRE_V2 } from '@knowledge/contracts/onboarding/builtin';
import { answers } from '../auth/personalization.dto.js';
import { PrismaService } from '../prisma/prisma.service.js';

const copy = z.string().max(1000).refine(value => !value || isProfileText(value));
const localized = z.strictObject({ en: copy, ru: copy });
const id = z.string().max(100).regex(/^[a-z][a-z0-9-]*$/).refine(value => value !== 'constructor');
const question = z.strictObject({
  id, type: z.enum(DRAFT_QUESTION_TYPES), key: z.string().max(100), prompt: localized,
  required: z.boolean(), audience: z.enum(ANSWER_AUDIENCES),
  options: z.array(z.strictObject({ value: z.string().max(100), label: localized })).max(32),
  whenAny: z.array(z.strictObject({
    questionId: id, op: z.enum(['equals', 'includes']), value: z.string().max(100),
  })).max(100),
});

function validMapping(q: DraftQuestion) {
  if (q.required && q.type === 'text') return false;
  if (!q.key) return !q.options.length;
  if (!DRAFT_MAPPINGS[q.type].includes(q.key)) return false;
  const allowed = draftOptionValues(q);
  const remaining = new Set(allowed);
  if (!q.options.every(option => remaining.delete(option.value))) return false;
  return q.type !== 'scale' || allowed.every((level, i) => q.options[i]?.value === level);
}

// A draft can be incomplete, but never contain executable rules, cycles or
// dangling references. Publication will also require complete, unique mappings.
export const editQuestionnaire = z.strictObject({
  revision: z.uuid().nullable(),
  questions: z.array(question).max(100).refine(questions => {
    const earlier = new Map<string, DraftQuestion>();
    for (const q of questions) {
      if (earlier.has(q.id) || !validMapping(q)) return false;
      for (const condition of q.whenAny) {
        const source = earlier.get(condition.questionId);
        if (!source?.options.some(option => option.value === condition.value)) return false;
        if (condition.op !== (source.type === 'multiselect' ? 'includes' : 'equals')) return false;
      }
      earlier.set(q.id, q);
    }
    return true;
  }),
});

function initialDraft(): AdminQuestionnaireDraftResponse {
  return {
    revision: null,
    questions: BUILTIN_QUESTIONNAIRE_V2.questions.map(q => ({
      id: q.id, type: q.type, key: q.key, audience: q.audience, required: q.required ?? false,
      prompt: { ...q.prompt }, options: q.type === 'text' ? [] : structuredClone([...q.options]),
      whenAny: q.when ? [q.when] : [...q.whenAny ?? []],
    })),
  };
}

@Injectable()
export class AdminQuestionnaireService {
  constructor(private readonly prisma: PrismaService) {}

  async read(): Promise<AdminQuestionnaireDraftResponse> {
    const row = await this.prisma.adminQuestionnaireDraft.findUnique({
      where: { id: 1 }, select: { questions: true, revision: true },
    });
    return row ? editQuestionnaire.parse(row) : initialDraft();
  }

  async save(updatedBy: string, body: unknown): Promise<AdminQuestionnaireDraftResponse> {
    const { revision, questions } = answers(editQuestionnaire, body);
    const data = { revision: randomUUID(), questions, updatedBy };
    const drafts = this.prisma.adminQuestionnaireDraft;
    // One statement even on first save, when two editors may both have null.
    const result = revision === null
      ? await drafts.createMany({ data: [{ id: 1, ...data }], skipDuplicates: true })
      : await drafts.updateMany({ where: { id: 1, revision }, data });
    if (!result.count) throw new ConflictException();
    return { revision: data.revision, questions };
  }
}

import { describe, expect, it } from 'vitest';
import { parseQuestionnaire, type DraftQuestion } from '@knowledge/contracts';
import { BUILTIN_QUESTIONNAIRE_V2 } from '@knowledge/contracts/onboarding/builtin';
import { AdminQuestionnaireService, editQuestionnaire } from '../src/admin/admin-questionnaire.service.js';
import { AuditService } from '../src/auth/audit.service.js';
import type { TokenAuthService } from '../src/auth/token-auth.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';

async function initial() {
  const db = { adminQuestionnaireDraft: { findUnique: async () => null } } as unknown as PrismaService;
  return new AdminQuestionnaireService(db, new AuditService(db), {} as TokenAuthService).read();
}

describe('admin questionnaire definitions (#2052)', () => {
  it('starts from a detached copy that round-trips through the publication parser', async () => {
    const draft = await initial();
    const { questions } = editQuestionnaire.parse(draft);
    const form = parseQuestionnaire({
      ...BUILTIN_QUESTIONNAIRE_V2,
      questions: questions.map(q => {
        const { options, whenAny, required, ...item } = q;
        const base = { ...item, whenAny: whenAny.length ? whenAny : undefined, required: required || undefined };
        if (q.type === 'text') return base;
        return { ...base, options };
      }),
    });
    expect(form).toEqual(BUILTIN_QUESTIONNAIRE_V2);
    draft.questions[0]!.prompt.en = 'Updated';
    expect(BUILTIN_QUESTIONNAIRE_V2.questions[0]!.prompt.en).not.toBe('Updated');
  });

  it('accepts blanks but rejects unsafe copy, invalid choice codes and invalid dependencies', async () => {
    const { questions } = await initial();
    const first = questions[0]!;
    const scale = questions.find(q => q.type === 'scale')!;
    const blank = { ...first, prompt: { en: '', ru: '  ' }, key: '', options: [] };
    const accepts = (...questions: DraftQuestion[]) => editQuestionnaire.safeParse({ revision: null, questions }).success;
    expect(accepts()).toBe(true);
    expect(accepts(blank)).toBe(true);
    expect(accepts(first, first)).toBe(false);
    expect(accepts({ ...first, prompt: { en: '\0', ru: '' } })).toBe(false);
    expect(accepts({ ...first, options: [{ ...first.options[0]!, value: 'root' }] })).toBe(false);
    expect(accepts({ ...first, options: [first.options[0]!, first.options[0]!] })).toBe(false);
    expect(accepts(first, { ...scale, options: [...scale.options].reverse() })).toBe(false);
    expect(accepts(scale, first)).toBe(false);
    expect(accepts(first, { ...scale, whenAny: [{ questionId: first.id, op: 'equals', value: 'research' }] })).toBe(false);
  });
});

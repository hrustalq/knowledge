// Data only (#2031). The browser and server parse the same versioned JSON.
// Unlike code-defined question flows, this format never accepts a predicate.
import {
  CAPABILITY_GOALS, CAPABILITY_IDS, type CapabilityAvailability, type CapabilityFamily, type CapabilityGoal, type CapabilityId,
} from '@knowledge/contracts/capabilities';
import { SUPPORTED_LOCALES, type Locale } from '@knowledge/contracts/core';
import {
  ANSWER_AUDIENCES, CAPABILITY_INTERESTS, EXPERIENCE_DOMAINS, EXPERIENCE_LEVELS,
  PROFILE_TEXT_LIMITS, isProfileText,
  type AnswerAudience, type PersonalizationAnswer, type PersonalizationAnswersResponse,
} from '@knowledge/contracts/identity';

export const PROFILE_GOALS = [...CAPABILITY_GOALS, 'other'] as const;

type Localized = Readonly<Record<Locale, string>>;
type Option = Readonly<{ value: string; label: Localized }>;

export interface OnboardingCondition {
  readonly questionId: string;
  readonly op: 'equals' | 'includes';
  readonly value: string;
}

// Only preferredMethodology maps to a profile field. The other selections
// are private draft context, never consent, permissions or profile writes.
const selections = {
  collaborators: ['solo', 'team', 'external'],
  preferredMethodology: ['discovery', 'construction', 'freeform', 'import', 'blank'],
  collaboration: ['shared', 'review', 'publish'],
  theme: ['system', 'light', 'dark'],
  density: ['compact', 'spacious'],
  guidance: ['steps', 'hints', 'minimal'],
} as const;
const ecosystem = ['files', 'web', 'repositories', 'specifications', 'clients', 'recordings'] as const;

interface QuestionBase {
  readonly id: string;
  readonly prompt: Localized;
  /** Intended audience for display before entry. Never a consent decision. */
  readonly audience: AnswerAudience;
  readonly required?: boolean;
  readonly when?: OnboardingCondition;
  /** Any one earlier active answer may make this question relevant. */
  readonly whenAny?: readonly OnboardingCondition[];
}

/** Values are language-independent. Draft-only keys are excluded from the profile projection. */
export type OnboardingQuestion = QuestionBase & (
  | { readonly type: 'multiselect'; readonly key: 'goals' | 'ecosystem'; readonly options: readonly Option[] }
  | { readonly type: 'select'; readonly key: keyof typeof selections; readonly options: readonly Option[] }
  | { readonly type: 'choice'; readonly key: `interests.${CapabilityId}`; readonly options: readonly Option[] }
  | { readonly type: 'scale'; readonly key: `experience.${typeof EXPERIENCE_DOMAINS[number]}`; readonly options: readonly Option[] }
  | { readonly type: 'text'; readonly key: keyof typeof PROFILE_TEXT_LIMITS }
);

export interface OnboardingQuestionnaire {
  readonly version: number;
  readonly scope: PersonalizationAnswersResponse['scope'];
  readonly questions: readonly OnboardingQuestion[];
}

// The editor can hold blank copy, an unassigned mapping and empty choices.
// Keep these working types separate from immutable, publishable definitions.
export const DRAFT_QUESTION_TYPES = ['select', 'multiselect', 'choice', 'scale', 'text'] as const;
export interface DraftQuestion {
  id: string;
  type: typeof DRAFT_QUESTION_TYPES[number];
  key: string;
  prompt: Record<Locale, string>;
  audience: AnswerAudience;
  required: boolean;
  options: { value: string; label: Record<Locale, string> }[];
  whenAny: OnboardingCondition[];
}

export interface AdminQuestionnaireDraftResponse {
  revision: string | null;
  questions: DraftQuestion[];
  rules: DraftRecommendationRules;
}

// One working copy, never a member publication or a permission decision.
export const DRAFT_PRESET_KEYS = ['default', ...PROFILE_GOALS] as const;
export const DRAFT_METHODOLOGIES = ['discovery', 'construction'] as const;
export const DRAFT_PRIORITIES = ['high', 'normal', 'low'] as const;

export interface DraftRecommendationRules {
  groups: { family: CapabilityFamily; capabilities: CapabilityId[] }[];
  presets: {
    key: 'default' | CapabilityGoal | 'other';
    groups: CapabilityFamily[];
    capabilities: CapabilityId[];
    /** An unanswered goal preset inherits the default suggestion. */
    methodology: typeof DRAFT_METHODOLOGIES[number] | null;
  }[];
  priorities: { capabilityId: CapabilityId; priority: typeof DRAFT_PRIORITIES[number] }[];
}

// A workspace can append copy, never rules, answer mappings or permission grants.
export const WORKSPACE_ONBOARDING_LIMITS = {
  welcome: 1000, label: 200, url: 1024, resources: 10, tasks: 10, questions: 10,
} as const;

export interface WorkspaceOnboardingContent {
  welcome: Record<Locale, string>;
  resources: { label: Record<Locale, string>; url: string }[];
  tasks: { label: Record<Locale, string>; capabilityId: CapabilityId }[];
  /** Optional private text prompts. No field or audience is configurable. */
  questions: { label: Record<Locale, string> }[];
}

export interface WorkspaceOnboardingResponse {
  revision: string | null;
  content: WorkspaceOnboardingContent;
  capabilities: CapabilityId[];
  inherited: {
    version: number;
    questions: { prompt: Localized; audience: AnswerAudience; options: Localized[] }[];
  };
}

export function isOnboardingResource(value: string): boolean {
  if (!isProfileText(value) || !/^https:\/\/[^/]/i.test(value) || /[\\\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

export const DRAFT_MAPPINGS: Record<DraftQuestion['type'], readonly string[]> = {
  select: Object.keys(selections),
  multiselect: ['goals', 'ecosystem'],
  choice: CAPABILITY_IDS.map(id => 'interests.' + id),
  scale: EXPERIENCE_DOMAINS.map(domain => 'experience.' + domain),
  text: Object.keys(PROFILE_TEXT_LIMITS),
};

export function draftOptionValues({ type, key }: Pick<DraftQuestion, 'type' | 'key'>): readonly string[] {
  if (!DRAFT_MAPPINGS[type].includes(key)) return [];
  switch (type) {
    case 'select': return selections[key as keyof typeof selections];
    case 'multiselect': return key === 'goals' ? PROFILE_GOALS : ecosystem;
    case 'choice': return CAPABILITY_INTERESTS;
    case 'scale': return EXPERIENCE_LEVELS;
    case 'text': return [];
  }
}

function record(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function only(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

function localized(value: unknown): Localized | null {
  if (!record(value) || !only(value, SUPPORTED_LOCALES)) return null;
  for (const locale of SUPPORTED_LOCALES) {
    const label = value[locale];
    if (typeof label !== 'string' || !isProfileText(label.trim())) return null;
  }
  return Object.freeze({ en: value.en as string, ru: value.ru as string });
}

function options(input: unknown, allowed: readonly string[]): readonly Option[] | null {
  if (!Array.isArray(input) || !input.length || input.length > allowed.length) return null;
  const remaining = new Set(allowed);
  const result: Option[] = [];
  for (const item of input) {
    if (!record(item) || !only(item, ['value', 'label'])) return null;
    const label = localized(item.label);
    if (!label || typeof item.value !== 'string' || !remaining.delete(item.value)) return null;
    result.push(Object.freeze({ value: item.value, label }));
  }
  return Object.freeze(result);
}

// References go strictly backwards in dependency order. This rules out self
// references and cycles, and lets evaluation ignore stale hidden answers in one pass.
function condition(input: unknown, earlier: Map<string, OnboardingQuestion>): OnboardingCondition | null {
  if (!record(input) || !only(input, ['questionId', 'op', 'value'])) return null;
  const { questionId, value } = input;
  if (typeof questionId !== 'string' || typeof value !== 'string') return null;
  const source = earlier.get(questionId);
  if (!source || source.type === 'text' || !source.options.some(option => option.value === value)) return null;
  const op = source.type === 'multiselect' ? 'includes' : 'equals';
  if (input.op !== op) return null;
  return Object.freeze({ questionId, op, value });
}

function question(input: unknown, earlier: Map<string, OnboardingQuestion>): OnboardingQuestion | null {
  if (!record(input)) return null;
  const { id, type, key, audience = 'personal', required } = input;
  const fields = ['id', 'type', 'key', 'prompt', 'audience', 'required', 'when', 'whenAny'];
  if (type !== 'text') fields.push('options');
  if (!only(input, fields) || typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id) || id === 'constructor') return null;
  if (earlier.has(id) || (required !== undefined && typeof required !== 'boolean')) return null;
  const intended = ANSWER_AUDIENCES.find(a => a === audience);
  const prompt = localized(input.prompt);
  if (!intended || !prompt) return null;
  const when = input.when === undefined ? undefined : condition(input.when, earlier);
  if (when === null) return null;
  let whenAny: OnboardingCondition[] | undefined;
  if (input.whenAny !== undefined) {
    if (when || !Array.isArray(input.whenAny) || !input.whenAny.length) return null;
    whenAny = [];
    for (const item of input.whenAny) {
      const parsed = condition(item, earlier);
      if (!parsed) return null;
      whenAny.push(parsed);
    }
    Object.freeze(whenAny);
  }
  const base: QuestionBase = { id, prompt, audience: intended, required, when, whenAny };
  switch (type) {
    case 'multiselect': {
      if (key !== 'goals' && key !== 'ecosystem') return null;
      const values = options(input.options, key === 'goals' ? PROFILE_GOALS : ecosystem);
      if (!values) return null;
      return { ...base, type, key, options: values };
    }
    case 'select': {
      if (typeof key !== 'string' || !Object.hasOwn(selections, key)) return null;
      const field = key as keyof typeof selections;
      const values = options(input.options, selections[field]);
      if (!values) return null;
      return { ...base, type, key: field, options: values };
    }
    case 'choice': {
      const capability = CAPABILITY_IDS.find(item => key === 'interests.' + item);
      const values = options(input.options, CAPABILITY_INTERESTS);
      if (!capability || !values) return null;
      return { ...base, type, key: `interests.${capability}`, options: values };
    }
    case 'scale': {
      const domain = EXPERIENCE_DOMAINS.find(item => key === 'experience.' + item);
      const values = options(input.options, EXPERIENCE_LEVELS);
      if (!domain || !values || !EXPERIENCE_LEVELS.every((level, i) => values[i]?.value === level)) return null;
      return { ...base, type, key: `experience.${domain}`, options: values };
    }
    case 'text':
      if (required || (key !== 'responsibilities' && key !== 'preferredMethodology')) return null;
      return { ...base, type, key };
    default:
      return null;
  }
}

/** Validate untrusted JSON and return a detached, immutable definition, or null. */
export function parseQuestionnaire(input: unknown): OnboardingQuestionnaire | null {
  if (!record(input) || !only(input, ['version', 'scope', 'questions'])) return null;
  const { version, scope, questions } = input;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return null;
  if (scope !== 'person' && scope !== 'person-in-workspace') return null;
  if (!Array.isArray(questions) || !questions.length) return null;
  const earlier = new Map<string, OnboardingQuestion>();
  const keys = new Set<string>();
  for (const item of questions) {
    const parsed = question(item, earlier);
    if (!parsed || keys.has(parsed.key) || (scope === 'person-in-workspace' && parsed.type !== 'choice')) return null;
    earlier.set(parsed.id, Object.freeze(parsed));
    keys.add(parsed.key);
  }
  return Object.freeze({ version, scope, questions: Object.freeze([...earlier.values()]) });
}

export function parseQuestionnaireAnswer(question: OnboardingQuestion, value: unknown): PersonalizationAnswer['value'] | null {
  if (question.type === 'text') {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!isProfileText(text) || text.length > PROFILE_TEXT_LIMITS[question.key]) return null;
    return text;
  }
  const allowed = new Set(question.options.map(option => option.value));
  if (question.type === 'multiselect') {
    if (!Array.isArray(value) || value.length > allowed.size) return null;
    for (const item of value) if (!allowed.delete(item)) return null;
    return [...value];
  }
  return typeof value === 'string' && allowed.has(value) ? value : null;
}

export function matchesOnboardingCondition(condition: OnboardingCondition, value: PersonalizationAnswer['value'] | undefined): boolean {
  if (condition.op === 'includes') return Array.isArray(value) && value.includes(condition.value);
  return value === condition.value;
}

export type QuestionnaireEvaluation =
  | { ok: false; reason: 'invalid-input' | 'unknown-question' | 'invalid-answer' }
  | { ok: true; active: string[]; missing: string[]; answers: PersonalizationAnswer[] };

/** Evaluate a parsed definition against the owner's draft, keyed by question ID.
 * Omission means unanswered. Only active answers can affect a later branch.
 * The result stays private, including answers with a requested shared audience. */
export function evaluateQuestionnaire(
  form: OnboardingQuestionnaire, draft: unknown, path?: QuestionnairePath,
): QuestionnaireEvaluation {
  if (!record(draft)) return { ok: false, reason: 'invalid-input' };
  if (!only(draft, form.questions.map(q => q.id))) return { ok: false, reason: 'unknown-question' };
  const active: string[] = [];
  const missing: string[] = [];
  const answers: PersonalizationAnswer[] = [];
  const values = new Map<string, PersonalizationAnswer['value']>();
  for (const q of form.questions) {
    if (path?.depth === 'explore' || path?.unavailable.includes(q.id)) continue;
    if (path?.depth === 'quick' && !path.quick.includes(q.id)) continue;
    if (q.when && !matchesOnboardingCondition(q.when, values.get(q.when.questionId))) continue;
    if (q.whenAny && !q.whenAny.some(c => matchesOnboardingCondition(c, values.get(c.questionId)))) continue;
    active.push(q.id);
    const raw = draft[q.id];
    if (!Object.hasOwn(draft, q.id) || (q.type === 'multiselect' && Array.isArray(raw) && !raw.length)) {
      if (q.required) missing.push(q.id);
      continue;
    }
    const value = parseQuestionnaireAnswer(q, raw);
    if (value === null) return { ok: false, reason: 'invalid-answer' };
    values.set(q.id, value);
    if (q.key === 'ecosystem' || (q.type === 'select' && q.key !== 'preferredMethodology')) continue;
    answers.push({ key: q.key, value });
  }
  return { ok: true, active, missing, answers };
}

// A small standalone definition, independent of the later journey and depth controls.
function option(value: string, en: string, ru: string): Option {
  return { value, label: { en, ru } };
}

const builtIn = parseQuestionnaire({
  version: 1,
  scope: 'person',
  questions: [
    {
      id: 'intentions', type: 'multiselect', key: 'goals',
      prompt: { en: 'What would you like to do?', ru: 'Чем вы хотите заняться?' },
      options: [
        option('personal-knowledge', 'Organize my notes', 'Упорядочить свои заметки'),
        option('team-knowledge', 'Share knowledge with my team', 'Обмениваться знаниями с командой'),
        option('research', 'Conduct research', 'Проводить исследования'),
        option('software-development', 'Develop software', 'Разрабатывать ПО'),
        option('system-documentation', 'Document systems', 'Документировать системы'),
        option('api-contracts', 'Describe API contracts', 'Описывать контракты API'),
        option('meetings', 'Keep meeting notes', 'Вести протоколы встреч'),
        option('publication', 'Publish material', 'Публиковать материалы'),
        option('ai-agents', 'Work with AI agents', 'Работать с ИИ-агентами'),
        option('exploration', 'Explore the platform', 'Изучить возможности платформы'),
        option('other', 'Something else', 'Другое'),
      ],
    },
    {
      id: 'git-interest', type: 'choice', key: 'interests.git-remote',
      when: { questionId: 'intentions', op: 'includes', value: 'software-development' },
      prompt: { en: 'How important is Git remote access to you?', ru: 'Насколько вам важен удалённый доступ по Git?' },
      options: [
        option('essential', 'Essential', 'Необходим'),
        option('interested', 'Interested', 'Интересен'),
        option('later', 'Later', 'Понадобится позже'),
        option('not-relevant', 'Not relevant', 'Не нужен'),
      ],
    },
    {
      id: 'git-level', type: 'scale', key: 'experience.git',
      when: { questionId: 'git-interest', op: 'equals', value: 'essential' },
      prompt: { en: 'How familiar are you with Git?', ru: 'Как хорошо вы знаете Git?' },
      options: [
        option('new', 'I have never used Git', 'Никогда не работал(а) с Git'),
        option('familiar', 'I know the basics', 'Знаю основы'),
        option('comfortable', 'I use Git regularly', 'Регулярно использую Git'),
        option('advanced', 'I customize Git workflows', 'Настраиваю процессы работы с Git'),
        option('expert', 'I design workflows and teach others', 'Разрабатываю процессы и обучаю других'),
      ],
    },
    {
      id: 'responsibilities', type: 'text', key: 'responsibilities',
      prompt: { en: 'What are your responsibilities?', ru: 'Чем вы занимаетесь?' },
    },
  ],
});
if (!builtIn) throw new Error('Invalid built-in onboarding questionnaire');
export const BUILTIN_QUESTIONNAIRE_V1 = builtIn;

// An attempt is private working data. A question's audience is never a grant.
export const QUESTIONNAIRE_DEPTHS = ['quick', 'guided', 'explore'] as const;
export type QuestionnaireDepth = typeof QUESTIONNAIRE_DEPTHS[number];
export const QUESTIONNAIRE_STATES = [
  'not-started', 'in-progress', 'awaiting-approval', 'ready-for-review',
  'applying', 'completed', 'skipped', 'needs-attention',
] as const;
export type QuestionnaireState = typeof QUESTIONNAIRE_STATES[number];

export interface QuestionnairePath {
  depth: QuestionnaireDepth;
  /** IDs in the published short path. Conditions still apply. */
  quick: string[];
  /** Exclusions resolved now, never pinned from a previous session. */
  unavailable: string[];
}

export interface QuestionnaireAttemptSummary {
  id: string;
  revision: string;
  state: QuestionnaireState;
  updatedAt: string;
}

export interface QuestionnaireAttemptsResponse {
  attempts: QuestionnaireAttemptSummary[];
}

export interface PersonalSetupOfferResponse {
  setupOfferDeclined: boolean;
}

export interface PersonalQuestionnaireAttemptsResponse extends QuestionnaireAttemptsResponse, PersonalSetupOfferResponse {}

export interface QuestionnaireAttemptResponse extends QuestionnaireAttemptSummary, QuestionnairePath {
  workspaceId: string | null;
  projectId: string | null;
  hasActions?: boolean;
  /** Previously confirmed setup preferences. Never populated from draft answers. */
  setupDisplay?: Pick<SetupDisplayPreferences, 'density' | 'guidance'>;
  form: OnboardingQuestionnaire;
  cursor: string | null;
  /** All edits, including inactive ones, for resume and conflict comparison only. */
  draft: Record<string, string | string[]>;
  active: string[];
  missing: string[];
}

export type RecommendationReason =
  | { source: 'preference'; interest: 'essential' | 'interested' }
  | { source: 'primary-goal' | 'secondary-goal'; goal: CapabilityGoal }
  | { source: 'methodology'; methodology: 'construction' | 'discovery' }
  | { source: 'experience'; domain: typeof EXPERIENCE_DOMAINS[number]; level: typeof EXPERIENCE_LEVELS[number] }
  | { source: 'usage' };

export interface OnboardingRecommendationsResponse {
  version: number;
  workspaceId: string | null;
  projectId: string | null;
  /** Highest priority first. Each setup uses the ordered steps in the capability catalogue. */
  suggestions: { capabilityId: CapabilityId; action: 'setup'; reason: RecommendationReason }[];
  /** Explicit requests that cannot start, with only the available next steps. */
  blocked: CapabilityAvailability[];
  deferred: CapabilityId[];
  rejected: CapabilityId[];
  conflicts: (
    | { kind: 'optional'; methodology: 'construction' | 'discovery'; omitted: CapabilityId; alternative: CapabilityId | null }
    | { kind: 'dependency'; capabilityId: CapabilityId; requires: CapabilityId }
  )[];
}

/** Dedicated OpenAI-compatible endpoint. All amounts are integer US cents. */
export interface AdminOnboardingAiResponse {
  revision: number;
  enabled: boolean;
  baseUrl: string;
  model: string;
  keyStatus: 'none' | 'ok' | 'unreadable';
  monthlyCents: number;
  requestCents: number;
  reservedCents: number;
  perMinute: number;
}

export interface OnboardingAiOfferResponse {
  provider: { baseUrl: string; model: string; revision: number } | null;
  answers: PersonalizationAnswer[];
}

export interface OnboardingAiReviewResponse {
  nonce: string;
  baseUrl: string;
  model: string;
  /** Exact personal data in the untrusted user message. */
  data: string;
}

export interface OnboardingAiResultResponse {
  status: 'suggested' | 'unavailable' | 'budget' | 'rate';
  goal?: CapabilityGoal | 'other';
  /** May only propose marking an unanswered tool as interested. */
  capabilityId?: CapabilityId;
}

export const SETUP_CONNECTIONS = ['connected-clients', 'repository-import', 'web-sources'] as const;
export const SETUP_ACTIONS = ['workspace', 'personal', 'project', ...SETUP_CONNECTIONS] as const;
export type SetupAction = typeof SETUP_ACTIONS[number];

export interface SetupDisplayPreferences {
  theme?: 'light' | 'dark' | 'system';
  density?: 'compact' | 'spacious';
  guidance?: 'steps' | 'hints' | 'minimal';
}

export interface ConfirmedActionsResponse {
  /** Saved choices may be inspected on replay. Device theme changes still require consent. */
  display?: SetupDisplayPreferences;
  attemptId: string;
  revision: string;
  state: 'applying' | 'needs-attention' | 'completed' | 'skipped';
  actions: {
    action: SetupAction;
    status: 'pending' | 'blocked' | 'changed' | 'failed' | 'succeeded' | 'skipped';
    /** Only current, readable destinations. Connections lead to separate authorization. */
    result?: { id: string; workspaceSlug?: string; projectSlug?: string };
  }[];
  /** Returned once to the browser that committed this change. Never on replay. */
  applyTheme?: 'light' | 'dark' | 'system';
}

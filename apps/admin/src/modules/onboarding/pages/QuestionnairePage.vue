<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { confirm } from '@knowledge/ui/confirm'
import { useI18n } from 'vue-i18n'
import {
  ANSWER_AUDIENCES, DRAFT_MAPPINGS, type AdminOnboardingDraft, type DraftQuestion, type Locale,
} from '@knowledge/contracts'
import { initialRecommendationRules } from '@knowledge/contracts/onboarding/recommendations'
import { Button } from '@knowledge/ui/button'
import { PageLayout, PageState } from '@knowledge/ui/layout'
import { api, isApiRequestError } from '@/shared/api/queries'
import { changeMapping, missingLanguages, newQuestion } from '../model/questions'
import QuestionConditions from './QuestionConditions.vue'
import QuestionFields from './QuestionFields.vue'
import RuleEditor from './RuleEditor.vue'
import QuestionnairePreview from './QuestionnairePreview.vue'

const { t, locale } = useI18n()
const path = '/v1/admin/onboarding/questionnaire'
const steps = ['questions', 'conditions', 'mappings', 'audiences', 'presets', 'rules', 'preview'] as const
const step = ref(0)
const current = computed(() => steps[step.value])
const draft = ref<AdminOnboardingDraft>()
const index = ref(0)
const questions = computed(() => draft.value?.questions ?? [])
const question = computed(() => questions.value[index.value])
const references = computed(() => questions.value.flatMap(q =>
  q.whenAny.filter(c => c.questionId === question.value?.id).map(c => c.value)))
const missing = computed(() => questions.value.filter(q => missingLanguages(q).length))
const duplicate = computed(() => questions.value.some(q => q !== question.value && q.key === question.value?.key))
const heading = ref<HTMLElement>()
const notice = ref<HTMLElement>()
const busy = ref(false)
const stale = ref(false)
const error = ref('')
const saved = ref(false)
watch(draft, () => { saved.value = false }, { deep: true })

// Compare only when leaving. A preview answer is never part of this snapshot.
// The questions-only endpoint cannot acknowledge a rules edit.
const builtInRules = JSON.stringify(initialRecommendationRules())
const rulesChanged = computed(() => draft.value && JSON.stringify(draft.value.rules) !== builtInRules)
let baseline = ''
function hasEdits() {
  return draft.value && JSON.stringify(draft.value) !== baseline
}
onBeforeRouteLeave(() => {
  if (!hasEdits()) return true
  return confirm({
    title: t('admin.draft.leave'), action: t('admin.draft.discard'),
    cancel: t('admin.draft.stay'), destructive: true,
  })
})
function warnIfUnsaved(event: BeforeUnloadEvent) {
  if (!hasEdits()) return
  event.preventDefault()
  event.returnValue = ''
}
onMounted(() => window.addEventListener('beforeunload', warnIfUnsaved))
onBeforeUnmount(() => window.removeEventListener('beforeunload', warnIfUnsaved))

function title(q: DraftQuestion, i: number) {
  const prompt = q.prompt[locale.value as Locale].trim() || t('admin.draft.untitled')
  const languages = missingLanguages(q).map(lang => t(`admin.draft.${lang}`))
  const note = languages.length ? t('admin.draft.needs', { languages: languages.join(', ') }) : ''
  return [String(i + 1), prompt, note].filter(Boolean).join(' · ')
}

async function move(to: number, preventScroll = false) {
  step.value = to
  await nextTick()
  heading.value?.focus({ preventScroll })
}

function add() {
  index.value = questions.value.push(newQuestion()) - 1
  void move(0)
}

function remove() {
  questions.value.splice(index.value, 1)
  index.value = Math.max(0, Math.min(index.value, questions.value.length - 1))
  void move(0)
}

function mapAnswer(event: Event) {
  const q = question.value
  if (q) changeMapping(q, q.type, (event.target as HTMLSelectElement).value)
}

async function load() {
  busy.value = true
  error.value = ''
  try {
    draft.value = { ...await api.get(path), rules: initialRecommendationRules() }
    baseline = JSON.stringify(draft.value)
    index.value = 0
    stale.value = false
    await move(0, true)
  } catch {
    error.value = t('admin.draft.loadFailed')
    await nextTick()
    notice.value?.focus()
  } finally {
    busy.value = false
  }
}
onMounted(load)

async function save() {
  if (!draft.value || stale.value || busy.value || rulesChanged.value) return
  busy.value = true
  saved.value = false
  error.value = ''
  try {
    const { revision, questions } = draft.value
    const result = await api.put(path, { body: { revision, questions } })
    draft.value.revision = result.revision
    baseline = JSON.stringify(draft.value)
    await nextTick()
    saved.value = true
  } catch (e) {
    stale.value = isApiRequestError(e) && e.status === 409
    error.value = t(stale.value ? 'admin.draft.stale' : 'admin.draft.saveFailed')
  } finally {
    busy.value = false
    await nextTick()
    notice.value?.focus()
  }
}
</script>

<template>
  <PageLayout :title="t('admin.nav.onboarding')" :subtitle="t('admin.sections.onboarding')">
    <div class="editor max-w-3xl space-y-4 text-sm">
      <div v-if="error || saved" ref="notice" tabindex="-1" class="space-y-2">
        <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
        <p v-else role="status">{{ t('admin.draft.saved') }}</p>
        <Button v-if="stale || !draft" variant="outline" :disabled="busy" @click="load">
          {{ t(stale ? 'admin.draft.reload' : 'admin.gate.retry') }}
        </Button>
      </div>
      <PageState v-if="busy && !draft" state="loading" :rows="4" />
      <fieldset v-if="draft" class="min-w-0 space-y-4" :disabled="busy">
        <div class="grid items-center gap-3 sm:flex sm:justify-between">
          <h2 class="font-display text-lg font-semibold">{{ t('admin.draft.title') }}</h2>
          <Button :disabled="busy || stale || rulesChanged" @click="save">{{ t('admin.draft.save') }}</Button>
        </div>
        <div v-if="rulesChanged" class="space-y-2 rounded-md border p-3">
          <p role="alert">{{ t('admin.rules.unsaved') }}</p>
          <Button variant="outline" @click="draft.rules = initialRecommendationRules(); move(step)">
            {{ t('admin.rules.discard') }}
          </Button>
        </div>
        <ol class="grid gap-1 sm:grid-cols-4 lg:grid-cols-7">
          <li v-for="(name, i) in steps" :key="name">
            <button
              class="h-full w-full rounded-md px-2 py-2 text-left hover:bg-muted sm:text-center"
              :class="{ 'bg-primary/10 font-medium text-primary': i === step }"
              :aria-current="i === step ? 'step' : undefined" @click="move(i)"
            >{{ i + 1 }} · {{ t(`admin.draft.${name}`) }}</button>
          </li>
        </ol>
        <p v-if="missing.length" role="status" class="rounded-md border border-dashed p-3">
          {{ t('admin.draft.incomplete', { n: missing.length }) }}
          <button class="underline" @click="index = questions.indexOf(missing[0]!); move(0)">{{ t('admin.draft.show') }}</button>
        </p>
        <div class="space-y-4 rounded-lg border p-4">
          <h3 ref="heading" tabindex="-1" class="font-display text-base font-semibold">
            {{ t(`admin.draft.${current}`) }}
          </h3>
          <QuestionnairePreview v-if="current === 'preview'" :questions="questions" :rules="draft.rules" />
          <RuleEditor v-else-if="current === 'presets' || current === 'rules'" v-model="draft.rules" :step="current" />
          <template v-else>
            <label v-if="questions.length" class="block">
              {{ t('admin.draft.question') }}
              <select v-model="index">
                <option v-for="(q, i) in questions" :key="q.id" :value="i">{{ title(q, i) }}</option>
              </select>
            </label>
            <div v-if="current === 'questions'" class="flex flex-wrap gap-2">
              <Button variant="outline" :disabled="questions.length >= 100" @click="add">{{ t('admin.draft.add') }}</Button>
              <Button v-if="question" variant="ghost" :disabled="!!references.length" @click="remove">{{ t('admin.draft.delete') }}</Button>
            </div>
            <p v-if="!question">{{ t('admin.draft.empty') }}</p>
            <template v-else>
              <p v-if="references.length && (current === 'questions' || current === 'mappings')" class="text-muted-foreground">
                {{ t('admin.draft.linked') }}
              </p>
              <p v-if="current === 'questions' && !question.key" class="text-muted-foreground">{{ t('admin.draft.chooseMapping') }}</p>
              <QuestionFields
                v-if="current === 'questions'" :key="question.id" v-model="draft.questions[index]!" :referenced="references"
              />
              <QuestionConditions
                v-else-if="current === 'conditions'" :key="question.id" v-model="question.whenAny" :earlier="questions.slice(0, index)"
              />
              <template v-else-if="current === 'mappings'">
                <p>{{ t('admin.draft.mappingHint') }}</p>
                <label class="block">
                  {{ t('admin.draft.key') }}
                  <select :value="question.key" :disabled="!!references.length" @change="mapAnswer">
                    <option value="">{{ t('admin.draft.unassigned') }}</option>
                    <option v-for="key in DRAFT_MAPPINGS[question.type]" :key="key" :value="key">{{ key }}</option>
                  </select>
                </label>
                <p v-if="duplicate && question.key" role="status">{{ t('admin.draft.duplicate') }}</p>
                <p v-for="option in question.options" :key="option.value">
                  {{ option.label[locale as Locale] || t('admin.draft.missing') }} → <code>{{ option.value }}</code>
                </p>
              </template>
              <fieldset v-else class="space-y-3">
                <legend class="mb-2">{{ t('admin.draft.audienceHint') }}</legend>
                <label v-for="audience in ANSWER_AUDIENCES" :key="audience" class="flex items-center gap-2">
                  <input v-model="question.audience" type="radio" name="audience" :value="audience" />
                  {{ t(`admin.draft.audience.${audience}`) }}
                </label>
              </fieldset>
            </template>
          </template>
        </div>
        <div class="flex flex-wrap gap-2">
          <Button v-if="step" variant="outline" @click="move(step - 1)">{{ t('admin.access.back') }}</Button>
          <Button v-if="step < steps.length - 1" @click="move(step + 1)">{{ t('admin.access.next') }}</Button>
        </div>
      </fieldset>
    </div>
  </PageLayout>
</template>

<style scoped>
.editor { overflow-wrap: anywhere; }
.editor :deep(button) { max-width: 100%; white-space: normal; height: auto; min-height: 2.25rem; }
.editor :deep(:focus-visible) { outline: 2px solid var(--primary); outline-offset: 3px; }
.editor :deep(select), .editor :deep(textarea) {
  display: block;
  width: 100%;
  min-width: 0;
  margin-top: .375rem;
  padding: .5rem;
  background: var(--background);
  border: 1px solid var(--input);
  border-radius: .375rem;
}
.editor :deep(input) { width: 1rem; height: 1rem; flex-shrink: 0; accent-color: var(--primary); }
.editor :deep(:disabled) { cursor: not-allowed; }
</style>

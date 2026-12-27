<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import type { Locale, OnboardingQuestion } from '@knowledge/contracts'
import { ensureLocaleMessages } from '@/shared/i18n'
import { answerLabel, projection, sectionName, suggestedTools, type Draft } from '../model/questionnaire'
import type { QuestionnaireSession } from '../model/use-questionnaire'
import { useSetupDisplay } from '../model/use-setup-display'
import { reconcileEdits, reviewEdits, type ReviewContext } from '../model/recommendation-review'
import RecommendationReview from './RecommendationReview.vue'
import OnboardingAi from './OnboardingAi.vue'
import QuestionnaireConflict from './QuestionnaireConflict.vue'
import QuestionnaireField from './QuestionnaireField.vue'
import SetupGuidance from './SetupGuidance.vue'

const props = defineProps<{ session: QuestionnaireSession; preview?: ReviewContext }>()
defineEmits<{ done: [] }>()
const edits = reviewEdits()
// Language here is local to the interview. Changing it must never update
// the account, browser preferences or the page behind the dialog.
const app = useI18n()
const i18n = useI18n({
  useScope: 'local', inheritLocale: false, locale: app.locale.value,
  messages: { [app.locale.value]: app.getLocaleMessage(app.locale.value) },
})
const { t, locale } = i18n
const languageError = ref(false)
async function switchLanguage() {
  const next = locale.value === 'en' ? 'ru' : 'en'
  try {
    await ensureLocaleMessages(i18n, next)
    locale.value = next
    languageError.value = false
  } catch {
    languageError.value = true
  }
}
const lang = computed(() => locale.value as Locale)
const { local, view, latest, saving, confirming, failed, closed, finished, action, save, retry, resolve } = props.session
const { spacing, guidance } = useSetupDisplay(!local.value.workspaceId)
const previewing = computed(() => props.preview && (finished.value?.hasActions || finished.value?.state === 'ready-for-review'))
function applying() {
  if (finished.value) finished.value = { ...finished.value, hasActions: true }
}
let lastReview: typeof finished.value
watch(finished, result => {
  if (!result || result.state !== 'ready-for-review') return
  if (lastReview) reconcileEdits(edits, lastReview, result)
  lastReview = result
})
const welcome = ref((local.value.state === 'not-started' && !local.value.cursor) || local.value.depth === 'explore')
const retryButton = ref<HTMLElement>()
const browse = ref(false)
const toolSearch = ref('')
const heading = ref<HTMLElement>()
const fields = ref<HTMLElement>()
const error = ref<string>()
const index = computed(() => view.value.sections.findIndex(section => section.some(q => q.id === local.value.cursor)))
const section = computed(() => view.value.sections[index.value])
const aiWorkspace = computed(() => local.value.workspaceId ?? props.preview?.workspaceId)
const tools = computed(() => section.value?.[0]?.type === 'choice')
const visible = computed(() => {
  const current = section.value ?? []
  if (!tools.value) return current
  if (browse.value) {
    const query = toolSearch.value.trim().toLowerCase()
    return current.filter(q => q.prompt[lang.value].toLowerCase().includes(query))
  }
  const goal = view.value.active.find(q => q.key === 'goals')
  const values = goal && local.value.draft[goal.id]
  return suggestedTools(current, Array.isArray(values) ? values : [], local.value.draft, local.value.depth === 'guided' ? 5 : 3)
})
const step = computed(() => {
  if (previewing.value) return 'recommendations'
  if (closed.value) return finished.value ? 'finished' : 'closed'
  if (latest.value) return 'conflict'
  if (welcome.value) return 'welcome'
  if (!section.value) return 'review'
  return sectionName(section.value[0]!)
})

// Keep the notices about privacy, saving, and the effects of each path outside
// optional guidance. A draft answer never changes the interview itself.
const instructions = computed(() => [
  t(tools.value && !welcome.value ? 'questionnaire.toolHint' : 'setupDisplay.answer'),
  t('setupDisplay.review'),
  t('setupDisplay.confirm'),
])
const hint = computed(() => {
  if (!welcome.value && tools.value) return t('questionnaire.toolHint')
  if (guidance.value === 'hints' && (welcome.value || index.value === 0)) return t('setupDisplay.answer')
})

// Don't make a person scroll through the entire unanswered catalogue to finish.
const review = computed(() => view.value.active.filter(q => q.type !== 'choice' || q.required || local.value.draft[q.id]))
const firstTool = computed(() => view.value.active.find(q => q.type === 'choice'))

function focusStep() {
  heading.value?.focus()
  heading.value?.scrollIntoView({ block: 'nearest' })
}
function focusRetry() {
  retryButton.value?.querySelector('button')?.focus()
}
onMounted(() => {
  if (failed.value && action.value !== 'save') focusRetry()
  else focusStep()
})
// Leave a person typing in a field alone on an autosave failure. A failed
// submission disables that fieldset, so move to the available recovery action.
watch([failed, action], () => {
  if (failed.value && action.value !== 'save') focusRetry()
}, { flush: 'post' })

function retrySave() {
  focusStep()
  retry()
}

watch([step, index], () => {
  browse.value = false
  toolSearch.value = ''
  error.value = undefined
  focusStep()
}, { flush: 'post' })

function start(depth: 'quick' | 'guided') {
  welcome.value = false
  // The depth switch can remove both the current section and its prerequisites.
  const previous = local.value.cursor
  const path = projection({ ...local.value, depth })
  // Moving from Quick tools to Guided should include the newly available
  // questions before tools, even though the original cursor still exists.
  const added = depth === 'guided' && local.value.depth === 'quick' && previous
    ? path.active.find(q => q.id === previous || !view.value.active.includes(q))
    : undefined
  const cursor = added?.id ?? path.active.find(q => q.id === previous)?.id ?? path.active[0]?.id ?? null
  save({ depth, cursor })
}

function change(question: OnboardingQuestion, raw: Draft[string] | null) {
  const draft = { ...local.value.draft }
  if (raw === null) delete draft[question.id]
  else draft[question.id] = raw
  error.value = undefined
  // Changing an earlier tool can hide the review link's original target.
  save({ draft, cursor: section.value![0]!.id })
  // Clearing a non-suggested tool removes its entire group from the short list.
  if (raw === null && !visible.value.some(q => q.id === question.id)) focusStep()
}

function toggleTools() {
  toolSearch.value = ''
  browse.value = !browse.value
  // If every tool now has an answer, the toggle itself disappears.
  if (!browse.value && visible.value.length === section.value?.length) focusStep()
}

function back() {
  const previous = (section.value ? index.value : view.value.sections.length) - 1
  if (previous < 0) welcome.value = true
  else save({ cursor: view.value.sections[previous]![0]!.id })
}

async function advance() {
  const missing = view.value.missing.find(id => !section.value || section.value.some(q => q.id === id))
  if (missing) {
    toolSearch.value = ''
    if (!section.value) save({ cursor: missing })
    await nextTick()
    error.value = missing
    await nextTick()
    fields.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
    return
  }
  if (section.value) save({ cursor: view.value.sections[index.value + 1]?.[0]?.id ?? null })
  else save({}, 'review')
}

async function edit(question: OnboardingQuestion) {
  save({ cursor: question.id })
  await nextTick()
  fields.value?.querySelector<HTMLElement>(`[data-question="${question.id}"] :is(input, textarea)`)?.focus()
}
</script>

<template>
  <div :lang="lang" :class="spacing.stack">
    <div class="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
      <span v-if="!welcome && !latest && !closed">
        {{ t('questionnaire.progress', { current: section ? index + 1 : view.sections.length + 1, total: view.sections.length + 1 }) }}
      </span>
      <span role="status">
        <template v-if="!failed && !latest && !closed && (saving || local.state !== 'not-started')">
          {{ saving ? t('common.saving') : t('questionnaire.saved') }}
        </template>
      </span>
    </div>
    <div v-if="failed" ref="retryButton" class="space-y-2">
      <p role="alert" class="text-destructive">{{ t('questionnaire.saveFailed') }}</p>
      <Button type="button" variant="outline" @click="retrySave">{{ t('common.retry') }}</Button>
    </div>
    <h2 ref="heading" tabindex="-1" class="rounded-sm text-xl font-semibold focus:outline-2 focus:outline-offset-4 focus:outline-primary">
      {{ t(`questionnaire.step.${step}`) }}
    </h2>
    <SetupGuidance
      v-if="previewing && !finished?.hasActions && guidance" :mode="guidance" :steps="instructions"
      :hint="t('setupDisplay.confirm')" :current="2"
    />
    <RecommendationReview
      v-if="previewing && finished && preview" :attempt="finished" :context="preview" :edits="edits"
      @applying="applying" @back="session.editReview" @done="$emit('done')"
    />
    <QuestionnaireConflict v-else-if="latest" :local="local" :latest="latest" @resolve="resolve" />
    <fieldset v-else-if="!closed" :disabled="action !== 'save' || confirming" class="min-w-0" :class="spacing.stack">
      <p class="text-sm text-muted-foreground">{{ t('questionnaire.privacy') }}</p>
      <SetupGuidance
        v-if="guidance || hint" :key="step" :mode="guidance" :steps="instructions" :hint="hint"
        :current="welcome || section ? 0 : 1"
      />
      <div v-if="welcome" class="grid" :class="spacing.grid">
        <Button type="button" class="h-auto min-h-11 whitespace-normal" @click="start('guided')">
          {{ t('questionnaire.recommended') }}
        </Button>
        <Button type="button" variant="outline" class="h-auto min-h-11 whitespace-normal" @click="start('quick')">
          {{ t('questionnaire.quick') }}
        </Button>
        <Button type="button" variant="ghost" class="h-auto min-h-11 whitespace-normal" @click="save({}, 'skip')">
          {{ t('questionnaire.explore') }}
        </Button>
        <p class="text-sm text-muted-foreground">{{ t('questionnaire.pathHint') }}</p>
        <Button type="button" variant="outline" :lang="lang === 'en' ? 'ru' : 'en'" @click="switchLanguage">
          {{ t('questionnaire.otherLanguage') }}
        </Button>
        <p v-if="languageError" role="alert" class="text-destructive">{{ t('questionnaire.languageFailed') }}</p>
      </div>
      <template v-else>
        <Button type="button" variant="outline" class="h-auto min-h-10 whitespace-normal" @click="welcome = true">
          {{ t(`questionnaire.${local.depth}`) }} · {{ t('questionnaire.switch') }}
        </Button>
        <div v-if="section" ref="fields" :class="spacing.stack">
          <p v-if="step === 'display'" class="text-sm text-muted-foreground">{{ t('questionnaire.displayHint') }}</p>
          <Button v-if="tools && (browse || visible.length < section.length)" type="button" variant="outline" :aria-expanded="browse" @click="toggleTools">
            {{ browse ? t('common.showFewer') : t('questionnaire.browse') }}
          </Button>
          <label v-if="tools && browse" class="block text-sm font-medium">
            {{ t('questionnaire.searchTools') }}
            <input v-model="toolSearch" type="search" class="mt-2 block min-h-11 w-full rounded-md border bg-background px-3 focus:outline-2 focus:outline-primary" />
          </label>
          <p v-if="tools && browse && !visible.length" role="status">{{ t('questionnaire.noTools') }}</p>
          <QuestionnaireField
            v-for="q in visible" :key="q.id" :question="q" :value="local.draft[q.id]" :error="error === q.id"
            :class="spacing.options" @change="change(q, $event)"
          />
          <OnboardingAi
            v-if="section[0]?.key === 'goals' || (tools && aiWorkspace)"
            :key="JSON.stringify([aiWorkspace, step])" :workspace-id="aiWorkspace" :session="session"
            :questions="section" :tools="tools" @accepted="error = undefined"
          />
        </div>
        <template v-else>
          <p class="text-sm text-muted-foreground">{{ t('questionnaire.reviewHint') }}</p>
          <dl class="divide-y">
            <div v-for="q in review" :key="q.id" class="space-y-1" :class="spacing.review">
              <dt class="font-medium">{{ q.prompt[lang] }}</dt>
              <dd class="text-sm text-muted-foreground">{{ t(`questionnaire.audience.${q.audience}`) }}</dd>
              <dd class="flex flex-wrap items-center justify-between gap-2">
                <span class="min-w-0 whitespace-pre-wrap">{{ answerLabel(q, local.draft[q.id], lang) || t('questionnaire.empty') }}</span>
                <Button type="button" variant="outline" :aria-label="t('questionnaire.edit', { prompt: q.prompt[lang] })" @click="edit(q)">
                  {{ t('common.edit') }}
                </Button>
              </dd>
            </div>
          </dl>
          <Button v-if="firstTool" type="button" variant="outline" class="h-auto min-h-10 whitespace-normal" @click="save({ cursor: firstTool.id })">
            {{ t('questionnaire.editTools') }}
          </Button>
        </template>
        <div class="flex flex-col gap-2 border-t pt-4 sm:flex-row">
          <Button type="button" variant="outline" @click="back">{{ t('common.back') }}</Button>
          <Button v-if="section && !section.some(q => q.required)" type="button" variant="ghost" @click="advance">{{ t('questionnaire.skip') }}</Button>
          <Button type="button" class="h-auto min-h-10 whitespace-normal sm:ml-auto" @click="advance">
            {{ section ? t('common.next') : t('questionnaire.finish') }}
          </Button>
        </div>
      </template>
    </fieldset>
  </div>
</template>

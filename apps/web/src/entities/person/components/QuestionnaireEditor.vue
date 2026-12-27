<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import type { Locale, OnboardingQuestion } from '@knowledge/contracts'
import { answerLabel, projection, suggestedTools, type Draft } from '../model/questionnaire'
import type { QuestionnaireSession } from '../model/use-questionnaire'
import OnboardingAi from './OnboardingAi.vue'
import QuestionnaireConflict from './QuestionnaireConflict.vue'
import QuestionnaireField from './QuestionnaireField.vue'

const props = defineProps<{ session: QuestionnaireSession }>()
const { t, locale } = useI18n()
const lang = computed(() => locale.value as Locale)
const { local, view, latest, saving, failed, closed, finished, action, save, retry, resolve } = props.session
const welcome = ref((local.value.state === 'not-started' && !local.value.cursor) || local.value.depth === 'explore')
const retryButton = ref<HTMLElement>()
const browse = ref(false)
const heading = ref<HTMLElement>()
const fields = ref<HTMLElement>()
const error = ref<string>()
const index = computed(() => view.value.sections.findIndex(section => section.some(q => q.id === local.value.cursor)))
const section = computed(() => view.value.sections[index.value])
const tools = computed(() => section.value?.[0]?.type === 'choice')
const visible = computed(() => {
  const current = section.value ?? []
  if (!tools.value || browse.value) return current
  const goal = view.value.active.find(q => q.key === 'goals')
  const values = goal && local.value.draft[goal.id]
  return suggestedTools(current, Array.isArray(values) ? values : [], local.value.draft)
})
const step = computed(() => {
  if (closed.value) return finished.value ? 'finished' : 'closed'
  if (latest.value) return 'conflict'
  if (welcome.value) return 'welcome'
  if (!section.value) return 'review'
  if (tools.value) return 'tools'
  return section.value[0]!.type
})

function focusStep() {
  heading.value?.focus()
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
  error.value = undefined
  focusStep()
}, { flush: 'post' })

function start(depth: 'quick' | 'guided') {
  welcome.value = false
  // The depth switch can remove both the current section and its prerequisites.
  const previous = local.value.cursor
  const path = projection({ ...local.value, depth })
  const cursor = path.active.find(q => q.id === previous)?.id ?? path.active[0]?.id ?? null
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
  if (tools.value) browse.value = true
  await nextTick()
  fields.value?.querySelector<HTMLElement>(`[data-question="${question.id}"] input, textarea`)?.focus()
}
</script>

<template>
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
  <QuestionnaireConflict v-if="latest" :local="local" :latest="latest" @resolve="resolve" />
  <fieldset v-else-if="!closed" :disabled="action !== 'save'" class="min-w-0 space-y-5">
    <p class="text-sm text-muted-foreground">{{ t('questionnaire.privacy') }}</p>
    <div v-if="welcome" class="grid gap-3">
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
    </div>
    <template v-else>
      <Button type="button" variant="outline" class="h-auto min-h-10 whitespace-normal" @click="welcome = true">
        {{ t(`questionnaire.${local.depth}`) }} · {{ t('questionnaire.switch') }}
      </Button>
      <div v-if="section" ref="fields" class="space-y-5">
        <Button v-if="tools && (browse || visible.length < section.length)" type="button" variant="outline" :aria-expanded="browse" @click="toggleTools">
          {{ browse ? t('common.showFewer') : t('questionnaire.browse') }}
        </Button>
        <QuestionnaireField
          v-for="q in visible" :key="q.id" :question="q" :value="local.draft[q.id]" :error="error === q.id"
          @change="change(q, $event)"
        />
        <OnboardingAi
          v-if="!local.workspaceId && section[0]?.type === 'multiselect'"
          :attempt-id="local.id" :question="section[0]" :saving="saving || failed"
        />
      </div>
      <dl v-else class="divide-y">
        <div v-for="q in view.active" :key="q.id" class="space-y-1 py-3">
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
      <div class="flex flex-col gap-2 border-t pt-4 sm:flex-row">
        <Button type="button" variant="outline" @click="back">{{ t('common.back') }}</Button>
        <Button v-if="section && !section.some(q => q.required)" type="button" variant="ghost" @click="advance">{{ t('questionnaire.skip') }}</Button>
        <Button type="button" class="sm:ml-auto" @click="advance">
          {{ section ? t('common.next') : t('questionnaire.finish') }}
        </Button>
      </div>
    </template>
  </fieldset>
</template>

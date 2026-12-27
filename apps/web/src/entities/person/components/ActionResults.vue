<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Ref } from 'vue'
import { useEventListener } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import { SETUP_CONNECTIONS, type ConfirmedActionsResponse, type Locale, type SetupAction } from '@knowledge/contracts'
import { TOOL_LABELS } from '@knowledge/contracts/onboarding/tools'
import { api, isApiRequestError } from '@/shared/api/queries'
import { getThemePreference, setThemePreference } from '@/shared/utils/theme'
import { actionsPath, linkFor, type Result, type Submission } from '../model/confirmed-actions'
import { useSetupDisplay, type SetupDisplay as Preferences } from '../model/use-setup-display'
import SetupDisplay from './SetupDisplay.vue'

const props = defineProps<{ attemptId: string; submission?: Submission }>()
defineEmits<{ done: [] }>()
const { t, locale } = useI18n({ useScope: 'parent' })
const path = { attemptId: props.attemptId }
const { spacing } = useSetupDisplay()
const display = inject<Ref<Preferences | undefined>>('setupDisplay')
const initialTheme = getThemePreference()
const progress = shallowRef<ConfirmedActionsResponse>()
watch(() => progress.value?.display, next => {
  if (next && display) display.value = { ...display.value, ...next }
})
const problems = computed(() => progress.value?.actions.filter(row => ['failed', 'blocked', 'changed'].includes(row.status)))
const busy = ref(false)
const failed = ref(false)
const results = ref<HTMLElement>()
const message = ref<HTMLElement>()
const warning = computed(() => failed.value || progress.value?.state === 'needs-attention')
const summary = computed(() => {
  if (failed.value) return 'lost'
  if (busy.value) return 'working'
  return progress.value?.state ?? 'working'
})
const button = 'min-h-11 h-auto max-w-full whitespace-normal'
let left = false
onBeforeUnmount(() => { left = true })

function label(action: SetupAction) {
  const tool = SETUP_CONNECTIONS.find(id => id === action)
  return tool ? TOOL_LABELS[tool][locale.value as Locale] : t(`reviewPlan.results.${action}`)
}

function status(row: Result) {
  if (row.status === 'succeeded') {
    if (!row.result) return 'unavailable'
    if (SETUP_CONNECTIONS.some(id => id === row.action)) return 'authorize'
  }
  return row.status
}

async function read() {
  progress.value = await api.get(actionsPath, { path })
}

async function recover() {
  try {
    await read()
  } catch (error) {
    // Retry only the same confirmation if it never reached the server.
    // A separate click on each pending row authorizes its execution.
    if (progress.value || !props.submission || !isApiRequestError(error) || error.status !== 404) throw error
    progress.value = await api.post(actionsPath, { path, body: props.submission })
  }
}

async function step(action: SetupAction, operation: 'run' | 'skip', confirmedHere?: Submission) {
  // Only a successful confirmation binds this browser's submission. A
  // recovery read may instead return a plan confirmed on another device.
  const body = { workspaceId: confirmedHere?.workspaceId, revision: progress.value!.revision, action, operation }
  const response = await api.post(`${actionsPath}/step`, { path, body })
  progress.value = response
  if (!left && response.applyTheme && confirmedHere?.personal?.theme === response.applyTheme && initialTheme === getThemePreference()) {
    setThemePreference(response.applyTheme)
  }
}

async function begin() {
  if (!props.submission) return read()
  progress.value = await api.post(actionsPath, { path, body: props.submission })
  // Only the initial click drives the batch. Resuming, regaining focus or
  // recovering a lost response can only read, never authorize another step.
  for (const row of progress.value.actions) {
    if (left || row.status !== 'pending') return
    await step(row.action, 'run', props.submission)
    if (progress.value.state === 'needs-attention') return
  }
}

async function run(task: () => Promise<void>, focus = true) {
  if (busy.value) return
  busy.value = true
  failed.value = false
  try {
    await task()
  } catch {
    // A timeout is ambiguous. Fetch durable results before allowing a
    // retry, including when the lost response was the final one.
    try {
      await read()
    } catch {
      failed.value = true
    }
  } finally {
    busy.value = false
    await nextTick()
    if (!left && focus) message.value?.focus()
  }
}
// Capture focus before Vue patches the results, after any navigation
// during the request. Only replace focus when that control disappears.
watch([progress, failed], async () => {
  const active = document.activeElement
  if (!active || !results.value?.contains(active)) return
  await nextTick()
  if (!left && !active.isConnected) message.value?.focus()
})
onMounted(() => run(begin))
useEventListener('focus', () => run(read, false))
</script>

<template>
  <div ref="results" class="min-w-0 text-sm" :class="spacing.stack">
    <p ref="message" tabindex="-1" :role="warning ? 'alert' : 'status'" class="rounded-sm font-medium focus:outline-2 focus:outline-offset-2 focus:outline-ring">
      {{ t(`reviewPlan.results.${summary}`) }}
      <template v-if="!failed && !busy">
        <span v-for="row in problems" :key="row.action" class="sr-only">
          {{ label(row.action) }} — {{ t(`reviewPlan.results.${row.status}`) }}
        </span>
      </template>
    </p>
    <Button v-if="failed" type="button" :class="button" @click="run(recover)">{{ t('common.retry') }}</Button>
    <section v-for="row in progress?.actions" :key="row.action" :aria-label="label(row.action)" class="border-t" :class="spacing.row">
      <h3 class="font-semibold">{{ label(row.action) }}</h3>
      <p>{{ t(`reviewPlan.results.${status(row)}`) }}</p>
      <SetupDisplay v-if="!failed && row.action === 'personal' && progress?.display" :display="progress.display" />
      <a
        v-if="!failed && linkFor(row)" :href="busy ? undefined : linkFor(row)" tabindex="0" :aria-disabled="busy"
        class="inline-flex min-h-11 items-center rounded-sm text-primary underline focus-visible:outline-2 focus-visible:outline-ring"
      >
        {{ t('reviewPlan.results.open', { name: label(row.action) }) }}
      </a>
      <div v-if="!failed && !['succeeded', 'skipped'].includes(row.status)" class="flex flex-col gap-2 sm:flex-row">
        <Button type="button" :class="button" :aria-disabled="busy" @click="run(() => step(row.action, 'run'))">{{ t('common.retry') }}</Button>
        <Button type="button" variant="outline" :class="button" :aria-disabled="busy" @click="run(() => step(row.action, 'skip'))">{{ t('questionnaire.skip') }}</Button>
      </div>
    </section>
    <Button type="button" variant="outline" :class="button" @click="$emit('done')">{{ t('common.close') }}</Button>
  </div>
</template>

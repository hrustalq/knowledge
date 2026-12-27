<script setup lang="ts">
import { nextTick, onMounted, provide, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import { openAttempt, useQuestionnaire, type Context, type QuestionnaireSession } from '../model/use-questionnaire'
import type { ReviewContext } from '../model/recommendation-review'
import type { SetupDisplay } from '../model/use-setup-display'
import QuestionnaireEditor from './QuestionnaireEditor.vue'

const props = defineProps<{ context?: Context; preview?: ReviewContext; expectedUserId?: string }>()
const emit = defineEmits<{ reviewed: [id: string, revision: string]; skipped: []; done: [] }>()
const { t } = useI18n()
const editor = shallowRef<QuestionnaireSession>()
const setupDisplay = ref<SetupDisplay>()
provide('setupDisplay', setupDisplay)
let fresh = false

function startNew() {
  fresh = true
  void load()
}

// Keep unresolved writes in this mounted form only, never on disk or in a
// shared query cache. A successful save can be reopened from the API.
const suspended = new Map<string, QuestionnaireSession>()
let activeKey = ''
const failed = ref(false)
const error = ref<HTMLElement>()
let generation = 0

function unresolved(session?: QuestionnaireSession) {
  return !!session && (session.saving.value || session.failed.value || !!session.latest.value)
}

defineExpose({
  hasUnsavedChanges: () => unresolved(editor.value) || suspended.size > 0,
  reviewReady: () => !editor.value?.finished.value?.hasActions && editor.value?.finished.value?.state === 'ready-for-review',
})

async function load() {
  const current = ++generation
  const previous = editor.value
  if (previous && unresolved(previous)) {
    suspended.set(activeKey, previous)
  }
  editor.value = undefined
  failed.value = false
  const key = JSON.stringify([props.context?.workspaceId, props.context?.projectId])
  try {
    const pending = suspended.get(key)
    if (pending) await pending.resume()
    const session = pending ?? useQuestionnaire(await openAttempt(props.context, !!props.preview && !fresh, props.expectedUserId))
    if (generation !== current) return
    suspended.delete(key)
    activeKey = key
    fresh = false
    setupDisplay.value = session.local.value.setupDisplay
    editor.value = session
  } catch {
    if (generation !== current) return
    failed.value = true
    await nextTick()
    error.value?.focus()
  }
}

watch(() => editor.value?.finished.value, result => {
  if (!result) return
  if (result.state === 'skipped') emit('skipped')
  else emit('reviewed', result.id, result.revision)
})
onMounted(load)
watch([() => props.context?.workspaceId, () => props.context?.projectId], load)
</script>

<template>
  <section class="mx-auto w-full max-w-2xl space-y-5 p-4 wrap-anywhere" :aria-label="t('questionnaire.title')">
    <template v-if="editor">
      <QuestionnaireEditor :key="editor.local.value.id" :session="editor" :preview="preview" @done="emit('done')" />
      <Button
        v-if="preview && editor.finished.value?.hasActions && editor.finished.value.state === 'completed'"
        type="button" variant="outline" class="min-h-11 h-auto whitespace-normal" @click="startNew"
      >
        {{ t('reviewPlan.results.newSetup') }}
      </Button>
    </template>
    <template v-else-if="failed">
      <p ref="error" role="alert" tabindex="-1" class="focus:outline-2 focus:outline-primary">{{ t('questionnaire.loadFailed') }}</p>
      <Button type="button" variant="outline" @click="load">{{ t('common.retry') }}</Button>
    </template>
    <p v-else role="status">{{ t('common.loading') }}</p>
  </section>
</template>

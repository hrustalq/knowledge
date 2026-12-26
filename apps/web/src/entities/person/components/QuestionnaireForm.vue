<script setup lang="ts">
import { nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import { openAttempt, type Context } from '../model/use-questionnaire'
import type { Attempt } from '../model/questionnaire'
import QuestionnaireEditor from './QuestionnaireEditor.vue'

const props = defineProps<{ context?: Context }>()
const emit = defineEmits<{ reviewed: [id: string, revision: string]; skipped: [] }>()
const { t } = useI18n()
const attempt = shallowRef<Attempt>()
const failed = ref(false)
const error = ref<HTMLElement>()
let generation = 0

async function load() {
  const current = ++generation
  attempt.value = undefined
  failed.value = false
  try {
    const result = await openAttempt(props.context)
    if (generation === current) attempt.value = result
  } catch {
    if (generation !== current) return
    failed.value = true
    await nextTick()
    error.value?.focus()
  }
}

onMounted(load)
watch([() => props.context?.workspaceId, () => props.context?.projectId], load)
</script>

<template>
  <section class="mx-auto w-full max-w-2xl space-y-5 p-4 wrap-anywhere" :aria-label="t('questionnaire.title')">
    <QuestionnaireEditor
      v-if="attempt" :key="attempt.id" :initial="attempt"
      @reviewed="(id, revision) => emit('reviewed', id, revision)" @skipped="emit('skipped')"
    />
    <template v-else-if="failed">
      <p ref="error" role="alert" tabindex="-1" class="focus:outline-2 focus:outline-primary">{{ t('questionnaire.loadFailed') }}</p>
      <Button type="button" variant="outline" @click="load">{{ t('common.retry') }}</Button>
    </template>
    <p v-else role="status">{{ t('common.loading') }}</p>
  </section>
</template>

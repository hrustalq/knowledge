<script setup lang="ts">
import { ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { confirm } from '@knowledge/ui/confirm'
import { Button } from '@knowledge/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@knowledge/ui/dialog'
import { useAuthStore } from '@/stores/auth'

defineProps<{ disabled?: boolean }>()
type Form = typeof import('./QuestionnaireForm.vue').default
const QuestionnaireForm = shallowRef<Form>()
const loadFailed = ref(false)
const title = ref<HTMLElement>()
const auth = useAuthStore()
const { t } = useI18n()
const form = ref<InstanceType<Form>>()
const open = ref(false)
const reviewed = ref(false)

let lifetime: AbortController | undefined
watch(() => auth.me?.userId, () => finish(false))
watch(open, async (visible, _, onCleanup) => {
  if (!visible) return
  const controller = new AbortController()
  lifetime = controller
  onCleanup(() => controller.abort())
  reviewed.value = false
  if (QuestionnaireForm.value || loadFailed.value) return
  try {
    QuestionnaireForm.value = (await import('./QuestionnaireForm.vue')).default
  } catch {
    // A browser can cache a failed module load until a full navigation.
    loadFailed.value = true
  }
})

function reload() {
  window.location.reload()
}

async function changeOpen(visible: boolean) {
  if (!visible && form.value?.hasUnsavedChanges()) {
    const current = form.value
    const leave = await confirm({
      title: t('questionnaire.closeUnsaved'),
      description: t('questionnaire.closeHint'),
      action: t('common.close'),
      destructive: true,
    }, lifetime?.signal)
    if (!leave || current !== form.value) return
  }
  open.value = visible
}

function finish(saved: boolean) {
  open.value = false
  reviewed.value = saved
}
</script>

<template>
  <!-- Opt in only. Keeping the caller mounted preserves its URL, form and
       workspace selection, even when the person has no membership yet. -->
  <Dialog v-if="auth.me?.mode === 'session' && !auth.verificationPending" :key="auth.me.userId" :open="open" @update:open="changeOpen">
    <DialogTrigger as-child>
      <Button type="button" variant="outline" class="h-auto min-h-10 max-w-full whitespace-normal" :disabled="disabled">
        {{ t('questionnaire.entry') }}
      </Button>
    </DialogTrigger>
    <p v-if="reviewed" role="status" class="mt-2 text-sm text-muted-foreground">{{ t('questionnaire.reviewed') }}</p>
    <DialogContent class="gap-0 p-0 sm:max-w-2xl" @open-auto-focus.prevent="title?.focus()" @interact-outside.prevent>
      <DialogTitle as-child>
        <h2 ref="title" tabindex="-1" class="px-4 pt-4 pr-14 focus-visible:outline-2 focus-visible:outline-primary">{{ t('questionnaire.title') }}</h2>
      </DialogTitle>
      <DialogDescription class="sr-only">{{ t('questionnaire.privacy') }}</DialogDescription>
      <div v-if="loadFailed" class="space-y-3 p-4">
        <p role="alert">{{ t('questionnaire.downloadFailed') }}</p>
        <Button type="button" variant="outline" @click="reload">{{ t('questionnaire.reload') }}</Button>
      </div>
      <p v-else-if="!QuestionnaireForm" role="status" class="p-4">{{ t('common.loading') }}</p>
      <QuestionnaireForm v-else ref="form" @reviewed="finish(true)" @skipped="finish(false)" />
    </DialogContent>
  </Dialog>
</template>

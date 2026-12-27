<script setup lang="ts">
import { ref, shallowRef, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { confirm } from '@knowledge/ui/confirm'
import { Button } from '@knowledge/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@knowledge/ui/dialog'
import { useRoute } from 'vue-router'
import { useAuthStore } from '@/stores/auth'

const props = defineProps<{ disabled?: boolean; refreshing?: boolean; entryLabel?: string; expectedUserId?: string }>()
const emit = defineEmits<{ closed: [] }>()
type Form = typeof import('./QuestionnaireForm.vue').default
const QuestionnaireForm = shallowRef<Form>()
const loadFailed = ref(false)
const title = ref<HTMLElement>()
const entryId = useId()
const auth = useAuthStore()
const route = useRoute()
const { t } = useI18n()
const form = ref<InstanceType<Form>>()
const open = ref(false)
const reviewed = ref(false)

let lifetime: AbortController | undefined
watch([() => auth.me?.userId, () => route.meta.scope?.workspaceId], () => finish(false))
watch(open, async (visible, _, onCleanup) => {
  if (!visible) return emit('closed')
  lifetime = new AbortController()
  onCleanup(() => lifetime?.abort())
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
  // While summaries refresh the trigger still receives focus on close.
  if (visible && props.refreshing) return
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
  if (!visible) reviewed.value = !!form.value?.reviewReady()
  open.value = visible
}

function restoreFocus(event: Event) {
  // The discard prompt can still own focus as the questionnaire unmounts.
  // Reka treats it as a separate dialog and skips its normal trigger return.
  if (!document.activeElement?.closest('[role="alertdialog"][data-state="closed"]')) return
  event.preventDefault()
  document.getElementById(entryId)?.focus()
}

function preview() {
  // An in-flight save can finish while a discard warning owns focus.
  lifetime?.abort()
  lifetime = new AbortController()
}

function finish(saved: boolean) {
  lifetime?.abort()
  open.value = false
  reviewed.value = saved
}
</script>

<template>
  <!-- Opt in only. Keeping the caller mounted preserves its URL, form and
       workspace selection, even when the person has no membership yet. -->
  <Dialog v-if="auth.me?.mode === 'session' && !auth.verificationPending" :key="auth.me.userId" :open="open" @update:open="changeOpen">
    <DialogTrigger as-child>
      <Button :id="entryId" type="button" variant="outline" class="h-auto min-h-10 max-w-full whitespace-normal" :class="{ 'w-full min-h-11': entryLabel }" :disabled="disabled" :aria-disabled="refreshing || undefined">
        {{ entryLabel ?? t('questionnaire.entry') }}
      </Button>
    </DialogTrigger>
    <p v-if="reviewed" role="status" class="mt-2 text-sm text-muted-foreground">{{ t('questionnaire.reviewed') }}</p>
    <DialogContent class="gap-0 p-0 sm:max-w-2xl" @open-auto-focus.prevent="title?.focus()" @close-auto-focus="restoreFocus" @interact-outside.prevent>
      <DialogTitle as-child>
        <h2 ref="title" tabindex="-1" class="px-4 pt-4 pr-14 focus-visible:outline-2 focus-visible:outline-primary">{{ t('questionnaire.title') }}</h2>
      </DialogTitle>
      <DialogDescription class="sr-only">{{ t('questionnaire.privacy') }}</DialogDescription>
      <div v-if="loadFailed" class="space-y-3 p-4">
        <p role="alert">{{ t('questionnaire.downloadFailed') }}</p>
        <Button type="button" variant="outline" @click="reload">{{ t('questionnaire.reload') }}</Button>
      </div>
      <p v-else-if="!QuestionnaireForm" role="status" class="p-4">{{ t('common.loading') }}</p>
      <QuestionnaireForm v-else ref="form" :expected-user-id="props.expectedUserId ?? auth.me.userId" :preview="route.meta.scope ?? {}" @reviewed="preview" @done="finish(!!form?.reviewReady())" @skipped="finish(false)" />
    </DialogContent>
  </Dialog>
</template>

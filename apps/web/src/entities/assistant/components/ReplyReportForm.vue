<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import { ANSWER_FEEDBACK_COMMENT_MAX_CHARS } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { api } from '@/shared/api/queries'
import { voteSurface } from '../model/answer-feedback'
import { hasDraftBridge } from '../model/assistant.store'

const props = defineProps<{ messageId: string }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const comment = ref('')
const sending = ref(false)
const failed = ref(false)

async function submit() {
  const detail = comment.value.trim()
  if (!detail || sending.value) return
  sending.value = true
  failed.value = false
  try {
    await api.post('/v1/assistant/messages/{id}/report', {
      path: { id: props.messageId },
      body: { comment: detail, surface: voteSurface(hasDraftBridge()) },
    })
    toast.success(t('assistant.feedback.reportSent'))
    emit('close')
  } catch {
    failed.value = true
  } finally {
    sending.value = false
  }
}
</script>

<template>
  <form class="space-y-3 text-sm" :aria-busy="sending" @submit.prevent="submit">
    <label class="block space-y-2">
      <span class="font-medium">{{ t('assistant.feedback.reasonTitle') }}</span>
      <textarea
        v-model="comment"
        rows="4"
        required
        :maxlength="ANSWER_FEEDBACK_COMMENT_MAX_CHARS"
        :disabled="sending"
        class="w-full resize-y rounded-md border bg-background px-2.5 py-1.5 outline-none focus:border-ring focus:ring-3 focus:ring-ring"
        @keydown.enter.meta.prevent="submit"
        @keydown.enter.ctrl.prevent="submit"
      />
    </label>
    <p class="text-xs text-muted-foreground">{{ t('assistant.feedback.reportHint') }}</p>
    <p v-if="failed" role="alert" class="text-xs text-destructive">{{ t('assistant.feedback.reportError') }}</p>
    <div class="flex justify-end gap-2">
      <Button type="button" variant="ghost" size="sm" :disabled="sending" @click="emit('close')">{{ t('common.cancel') }}</Button>
      <Button type="submit" size="sm" :disabled="sending || !comment.trim()">{{ t('assistant.feedback.sendReport') }}</Button>
    </div>
  </form>
</template>

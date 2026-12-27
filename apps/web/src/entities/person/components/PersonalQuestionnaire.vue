<script setup lang="ts">
import { defineAsyncComponent, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@knowledge/ui/dialog'
import { useAuthStore } from '@/stores/auth'

defineProps<{ disabled?: boolean }>()
const QuestionnaireForm = defineAsyncComponent(() => import('./QuestionnaireForm.vue'))
const auth = useAuthStore()
const { t } = useI18n()
const open = ref(false)
const reviewed = ref(false)

watch(() => auth.me?.userId, () => finish(false))
watch(open, visible => {
  if (visible) reviewed.value = false
})

function finish(saved: boolean) {
  open.value = false
  reviewed.value = saved
}
</script>

<template>
  <!-- Opt in only. Keeping the caller mounted preserves its URL, form and
       workspace selection, even when the person has no membership yet. -->
  <Dialog v-if="auth.me?.mode === 'session' && !auth.verificationPending" :key="auth.me.userId" v-model:open="open">
    <DialogTrigger as-child>
      <Button type="button" variant="outline" class="h-auto min-h-10 max-w-full whitespace-normal" :disabled="disabled">
        {{ t('questionnaire.entry') }}
      </Button>
    </DialogTrigger>
    <p v-if="reviewed" role="status" class="mt-2 text-sm text-muted-foreground">{{ t('questionnaire.reviewed') }}</p>
    <DialogContent class="gap-0 p-0 sm:max-w-2xl" @open-auto-focus.prevent @interact-outside.prevent>
      <DialogTitle class="px-4 pt-4 pr-14">{{ t('questionnaire.title') }}</DialogTitle>
      <DialogDescription class="sr-only">{{ t('questionnaire.privacy') }}</DialogDescription>
      <QuestionnaireForm @reviewed="finish(true)" @skipped="finish(false)" />
    </DialogContent>
  </Dialog>
</template>

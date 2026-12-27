<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import type { Locale, OnboardingAiOfferResponse, OnboardingAiReviewResponse, OnboardingQuestion } from '@knowledge/contracts'
import { api, isApiRequestError } from '@/shared/api/queries'

const props = defineProps<{ attemptId: string; question: OnboardingQuestion; saving: boolean }>()
const { t, locale } = useI18n({ useScope: 'parent' })
const url = '/v1/me/onboarding-ai/{attemptId}'
const path = { attemptId: props.attemptId }
const offer = ref<OnboardingAiOfferResponse>()
const review = ref<OnboardingAiReviewResponse>()
const open = ref(false)
const busy = ref(false)
const error = ref('')
const text = ref('')
const keys = ref<string[]>([])
const goal = ref('')
const panel = ref<HTMLElement>()
const field = ref<HTMLTextAreaElement>()
const notice = ref<HTMLElement>()
const label = computed(() => {
  if (props.question.type !== 'multiselect') return
  return props.question.options.find(o => o.value === goal.value)?.label[locale.value as Locale]
})

// Never delay or disable the questionnaire while checking availability.
async function refreshOffer() {
  offer.value = await api.get(url, { path }).catch(() => undefined)
}
onMounted(refreshOffer)

async function edit() {
  review.value = undefined
  goal.value = error.value = ''
  open.value = true
  await nextTick()
  field.value?.focus()
}

async function decline() {
  open.value = false
  review.value = undefined
  keys.value = []
  text.value = goal.value = error.value = ''
  await nextTick()
  panel.value?.querySelector('button')?.focus()
}

async function submit() {
  const provider = offer.value?.provider
  if (!provider || busy.value) return
  busy.value = true
  error.value = ''
  const body = { revision: provider.revision, text: text.value, keys: keys.value }
  try {
    if (!review.value) {
      review.value = await api.post(`${url}/review`, { path, body })
    } else {
      const { nonce } = review.value
      review.value = undefined
      const result = await api.post(`${url}/send`, { path, body: { ...body, nonce, sendOnce: true } })
      goal.value = result.status === 'suggested' ? result.goal ?? '' : ''
      if (result.status === 'budget') error.value = t('questionnaire.ai.budget')
      else if (result.status === 'rate') error.value = t('questionnaire.ai.rate')
      else if (!label.value) error.value = t('questionnaire.ai.unavailable')
    }
  } catch (e) {
    if (isApiRequestError(e) && e.status === 409) {
      // A consent or provider change invalidates every previous selection.
      // Keep the private text, but never repeat a send automatically.
      review.value = undefined
      keys.value = []
      await refreshOffer()
      error.value = t(offer.value?.provider ? 'questionnaire.ai.changed' : 'questionnaire.ai.unavailable')
    } else error.value = t('questionnaire.ai.failed')
  } finally {
    busy.value = false
    await nextTick()
    notice.value?.focus()
  }
}
</script>

<template>
  <p v-if="open && !offer?.provider" ref="notice" role="alert" tabindex="-1" class="text-sm text-destructive focus-visible:outline-2 focus-visible:outline-primary">{{ error }}</p>
  <div v-else-if="offer?.provider" ref="panel" class="ai min-w-0 space-y-3 border-t pt-3 text-sm">
    <Button v-if="!open" type="button" variant="outline" class="h-auto min-h-11 whitespace-normal" @click="edit">
      {{ t('questionnaire.ai.open') }}
    </Button>
    <template v-else>
      <p class="font-medium">{{ t('questionnaire.ai.provider') }} · {{ offer.provider.baseUrl }} · {{ offer.provider.model }}</p>
      <p class="text-muted-foreground">{{ t('questionnaire.ai.hint') }}</p>
      <div v-if="busy" role="status">{{ t('common.loading') }}</div>
      <template v-else>
        <p v-if="error" ref="notice" tabindex="-1" role="alert" class="text-destructive">{{ error }}</p>
        <p v-if="label" ref="notice" tabindex="-1" role="status">{{ t('questionnaire.ai.suggested', { goal: label }) }}</p>
        <div v-else-if="review" ref="notice" tabindex="-1" class="space-y-2">
          <p>{{ t('questionnaire.ai.review', { url: review.baseUrl, model: review.model }) }}</p>
          <pre class="rounded-md bg-muted p-3 whitespace-pre-wrap wrap-anywhere">{{ review.data }}</pre>
        </div>
        <template v-else>
          <label class="block">
            {{ t('questionnaire.ai.text') }}
            <textarea ref="field" v-model="text" maxlength="500" rows="3" class="mt-1 w-full rounded-md border px-3 py-2" />
          </label>
          <fieldset v-if="offer.answers.length" class="min-w-0">
            <legend>{{ t('questionnaire.ai.include') }}</legend>
            <label v-for="answer in offer.answers" :key="answer.key" class="flex min-h-11 items-center gap-3">
              <input v-model="keys" type="checkbox" :value="answer.key" class="size-4 shrink-0 accent-primary"
                :disabled="keys.length >= 12 && !keys.includes(answer.key)" />
              <span>{{ answer.key }} · {{ Array.isArray(answer.value) ? answer.value.join(', ') : answer.value }}</span>
            </label>
          </fieldset>
        </template>
        <div class="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <Button v-if="!label" type="button" :disabled="saving || (!text.trim() && !keys.length)" @click="submit">
            {{ t(review ? 'questionnaire.ai.send' : 'questionnaire.ai.preview') }}
          </Button>
          <Button v-if="review || label" type="button" variant="outline" @click="edit">{{ t('common.edit') }}</Button>
          <Button type="button" variant="outline" @click="decline">{{ t('questionnaire.ai.decline') }}</Button>
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
.ai :deep(:focus-visible) {
  outline: 2px solid var(--primary);
  outline-offset: 3px;
}
</style>

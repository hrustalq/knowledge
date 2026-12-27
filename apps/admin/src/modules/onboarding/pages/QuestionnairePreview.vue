<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { PROFILE_TEXT_LIMITS, SUPPORTED_LOCALES, type DraftQuestion, type DraftRecommendationRules, type Locale } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import RulePreview from './RulePreview.vue'
import { visibleQuestions } from '../model/questions'

const props = defineProps<{ questions: DraftQuestion[]; rules: DraftRecommendationRules }>()
const { t, locale } = useI18n()
const language = ref(locale.value as Locale)
const answers = ref<Record<string, string | string[]>>({})
const generation = ref(0)
const visible = computed(() => visibleQuestions(props.questions, answers.value))

function previewText(key: string) {
  return t('admin.draft.' + key, {}, { locale: language.value })
}

function reset() {
  generation.value++
  answers.value = Object.fromEntries(props.questions.filter(q => q.type === 'multiselect').map(q => [q.id, []]))
}
reset()
</script>

<template>
  <p>{{ t('admin.draft.previewHint') }}</p>
  <label class="block">
    {{ t('admin.draft.language') }}
    <select v-model="language">
      <option v-for="lang in SUPPORTED_LOCALES" :key="lang" :value="lang">{{ t(`admin.draft.${lang}`) }}</option>
    </select>
  </label>
  <Button variant="outline" @click="reset">{{ t('admin.draft.reset') }}</Button>
  <RulePreview :key="generation" :rules="rules" :visible="visible" :answers="answers" :language="language" />
  <fieldset v-for="q in visible" :key="q.id" :lang="language" :aria-describedby="'audience-' + q.id" class="min-w-0 space-y-2 border-t pb-3">
    <legend class="w-full pt-3 font-medium">
      {{ q.prompt[language].trim() || previewText('missing') }}
      <span v-if="q.required"> · {{ previewText('required') }}</span>
    </legend>
    <p :id="'audience-' + q.id" class="text-muted-foreground">{{ previewText(`audience.${q.audience}`) }}</p>
    <textarea
      v-if="q.type === 'text'" v-model="answers[q.id]"
      :maxlength="PROFILE_TEXT_LIMITS[q.key as keyof typeof PROFILE_TEXT_LIMITS]"
      :aria-label="q.prompt[language].trim() || previewText('missing')"
    />
    <template v-else>
      <label v-for="option in q.options" :key="option.value" class="flex items-center gap-2">
        <input
          v-model="answers[q.id]" :name="q.id" :type="q.type === 'multiselect' ? 'checkbox' : 'radio'"
          :value="option.value"
        />
        {{ option.label[language].trim() || previewText('missing') }}
      </label>
      <p v-if="!q.options.length" class="text-destructive">{{ previewText('noChoices') }}</p>
    </template>
  </fieldset>
</template>

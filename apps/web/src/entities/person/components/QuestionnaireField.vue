<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { useI18n } from 'vue-i18n'
import { parseQuestionnaireAnswer, PROFILE_TEXT_LIMITS, type Locale, type OnboardingQuestion } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'

const props = defineProps<{ question: OnboardingQuestion; value?: string | string[]; error: boolean }>()
const emit = defineEmits<{ change: [value: string | string[] | null] }>()
const { t, locale } = useI18n({ useScope: 'parent' })
const lang = computed(() => locale.value as Locale)
const name = useId()
const goals = computed(() => Array.isArray(props.value) ? props.value : [])
const text = ref(typeof props.value === 'string' ? props.value : '')
const rejected = ref(false)
const choices = ref<HTMLElement>()

function editText(event: Event) {
  const input = event.target as HTMLTextAreaElement
  const value = input.value.trim()
  rejected.value = !!value && parseQuestionnaireAnswer(props.question, value) === null
  if (rejected.value) {
    input.value = text.value
    return
  }
  // Keep trailing spaces while typing. Send the same trimmed value the API stores.
  text.value = input.value
  emit('change', value || null)
}

function clearChoice() {
  choices.value?.querySelector('input')?.focus()
  emit('change', null)
}

function toggle(goal: string) {
  const next = goals.value.includes(goal) ? goals.value.filter(v => v !== goal) : [...goals.value, goal]
  emit('change', next.length ? next : null)
}

function prioritize(goal: string) {
  emit('change', [goal, ...goals.value.filter(v => v !== goal)])
}
</script>

<template>
  <fieldset class="min-w-0 space-y-2" :aria-describedby="name + '-hint'" :data-question="question.id">
    <legend :id="name" class="font-medium">{{ question.prompt[lang] }}</legend>
    <p :id="name + '-hint'" class="text-sm text-muted-foreground">
      {{ t(`questionnaire.audience.${question.audience}`) }} · {{ question.required ? t('common.required') : t('common.optional') }}
    </p>
    <p v-if="error" :id="name + '-error'" role="alert" class="text-sm text-destructive">{{ t('questionnaire.required') }}</p>
    <p v-if="rejected" role="alert" class="text-sm text-destructive">{{ t('questionnaire.invalidText') }}</p>
    <textarea
      v-if="question.type === 'text'" :value="text" :aria-labelledby="name"
      :maxlength="PROFILE_TEXT_LIMITS[question.key]" rows="3"
      class="w-full rounded-md border bg-background px-3 py-2 focus:outline-2 focus:outline-primary"
      @input="editText"
    />
    <template v-else>
      <div ref="choices" class="grid gap-1" :class="{ 'sm:grid-cols-2': question.type === 'choice' }">
        <label
          v-for="option in question.options" :key="option.value"
          class="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-3 py-2 hover:bg-muted has-checked:bg-accent has-focus-visible:outline-2 has-focus-visible:outline-primary"
        >
          <input
            v-if="question.type === 'multiselect'" type="checkbox" class="size-4 shrink-0 accent-primary"
            :checked="goals.includes(option.value)" :aria-invalid="error" :aria-describedby="error ? name + '-error' : undefined"
            @change="toggle(option.value)"
          />
          <input
            v-else type="radio" :name="name" class="size-4 shrink-0 accent-primary"
            :checked="value === option.value" :aria-invalid="error" :aria-describedby="error ? name + '-error' : undefined"
            @change="emit('change', option.value)"
          />
          {{ option.label[lang] }}
        </label>
      </div>
      <fieldset v-if="question.key === 'goals' && goals.length > 1" class="min-w-0 border-t pt-3">
        <legend class="pt-3 font-medium">{{ t('questionnaire.priority') }}</legend>
        <label
          v-for="option in question.options.filter(o => goals.includes(o.value))" :key="option.value"
          class="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-3 py-2 hover:bg-muted has-checked:bg-accent has-focus-visible:outline-2 has-focus-visible:outline-primary"
        >
          <input
            type="radio" :name="name + '-priority'" class="size-4 shrink-0 accent-primary"
            :checked="goals[0] === option.value" @change="prioritize(option.value)"
          />
          {{ option.label[lang] }}
        </label>
      </fieldset>
      <Button v-if="question.type !== 'multiselect' && value" type="button" size="sm" variant="ghost" @click="clearChoice">
        {{ t('common.clear') }}
      </Button>
    </template>
  </fieldset>
</template>

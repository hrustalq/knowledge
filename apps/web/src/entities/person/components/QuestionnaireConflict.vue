<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Locale } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { answerLabel, differences, type Attempt, type Draft } from '../model/questionnaire'

const props = defineProps<{ local: Attempt; latest: Attempt }>()
const emit = defineEmits<{ resolve: [draft: Draft, depth: Attempt['depth']] }>()
const { t, locale } = useI18n({ useScope: 'parent' })
const name = useId()
const sides = ['local', 'latest'] as const
const selected = ref<Record<string, typeof sides[number]>>({})
const pairs = computed(() => {
  const { local, latest } = props
  const changed = differences(latest, local)
  const lang = locale.value as Locale
  const rows = local.form.questions.filter(q => q.id in changed).map(q => ({
    id: q.id, prompt: q.prompt[lang],
    local: answerLabel(q, local.draft[q.id], lang),
    latest: answerLabel(q, latest.draft[q.id], lang),
  }))
  if (local.depth !== latest.depth) rows.unshift({
    id: '$depth', prompt: t('questionnaire.depth'),
    local: t(`questionnaire.${local.depth}`), latest: t(`questionnaire.${latest.depth}`),
  })
  return rows
})

function resolve() {
  const draft = { ...props.latest.draft }
  for (const { id } of pairs.value) {
    if (id === '$depth' || selected.value[id] !== 'local') continue
    const value = props.local.draft[id]
    if (value === undefined) delete draft[id]
    else draft[id] = value
  }
  emit('resolve', draft, selected.value.$depth === 'local' ? props.local.depth : props.latest.depth)
}
</script>

<template>
  <div class="space-y-5">
    <p role="alert">{{ pairs.length ? t('questionnaire.compare') : t('questionnaire.same') }}</p>
    <fieldset v-for="pair in pairs" :key="pair.id" class="min-w-0">
      <legend class="mb-2 font-medium">{{ pair.prompt }}</legend>
      <div class="grid gap-2 sm:grid-cols-2">
        <label
          v-for="side in sides" :key="side"
          class="min-w-0 cursor-pointer rounded-md border p-3 has-checked:border-primary has-checked:bg-accent has-focus-visible:outline-2 has-focus-visible:outline-primary"
        >
          <span class="flex items-center gap-2 text-sm font-medium">
            <input v-model="selected[pair.id]" :name="name + pair.id" type="radio" :value="side" class="size-4 accent-primary" />
            {{ t(`questionnaire.${side}`) }}
          </span>
          <span class="mt-2 block whitespace-pre-wrap">{{ pair[side] || t('questionnaire.empty') }}</span>
        </label>
      </div>
    </fieldset>
    <Button type="button" :disabled="pairs.some(pair => !selected[pair.id])" @click="resolve">
      {{ t('common.continue') }}
    </Button>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { DRAFT_QUESTION_TYPES, draftOptionValues, type DraftQuestion } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { changeMapping } from '../model/questions'
import LocalizedCopy from './LocalizedCopy.vue'

const q = defineModel<DraftQuestion>({ required: true })
const props = defineProps<{ referenced: string[] }>()
const { t } = useI18n()
const choices = ref<HTMLElement>()
const unused = computed(() => draftOptionValues(q.value).filter(value => !q.value.options.some(o => o.value === value)))

function changeType(event: Event) {
  const type = (event.target as HTMLSelectElement).value as DraftQuestion['type']
  changeMapping(q.value, type)
}

async function add(value: string) {
  q.value.options.push({ value, label: { en: '', ru: '' } })
  await nextTick()
  choices.value?.lastElementChild?.querySelector('textarea')?.focus()
}

async function remove(index: number) {
  q.value.options.splice(index, 1)
  await nextTick()
  choices.value?.focus()
}
</script>

<template>
  <LocalizedCopy v-model="q.prompt" :title="t('admin.draft.prompt')" />
  <label class="block">
    {{ t('admin.draft.type') }}
    <select :value="q.type" :disabled="!!props.referenced.length" @change="changeType">
      <option v-for="type in DRAFT_QUESTION_TYPES" :key="type" :value="type">{{ t(`admin.draft.types.${type}`) }}</option>
    </select>
  </label>
  <label v-if="q.type !== 'text'" class="flex items-center gap-2">
    <input v-model="q.required" type="checkbox" />{{ t('admin.draft.required') }}
  </label>
  <template v-if="q.type !== 'text'">
    <div ref="choices" tabindex="-1" class="space-y-3">
      <h3 class="font-semibold">{{ t('admin.draft.choices') }}</h3>
      <div v-for="(option, i) in q.options" :key="option.value" class="space-y-1 border-t pt-3">
        <LocalizedCopy v-model="option.label" :title="option.value" />
        <Button
          v-if="q.type !== 'scale'" variant="ghost" :disabled="referenced.includes(option.value)"
          :aria-label="t('admin.draft.removeChoice', { value: option.value })" @click="remove(i)"
        >{{ t('admin.draft.remove') }}</Button>
      </div>
    </div>
    <div class="flex flex-wrap gap-2">
      <Button v-for="value in unused" :key="value" variant="outline" @click="add(value)">
        {{ t('admin.draft.addChoice', { value }) }}
      </Button>
    </div>
  </template>
</template>

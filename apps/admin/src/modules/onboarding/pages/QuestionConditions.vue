<script setup lang="ts">
import { computed, ref, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { type DraftQuestion, type OnboardingCondition, type Locale } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'

const props = defineProps<{ earlier: DraftQuestion[] }>()
const conditions = defineModel<OnboardingCondition[]>({ required: true })
const { t, locale } = useI18n()
const panel = ref<HTMLElement>()
const sources = computed(() => props.earlier.filter(q => q.options.length))
const lang = computed(() => locale.value as Locale)

function summary(rule: OnboardingCondition) {
  const source = sources.value.find(q => q.id === rule.questionId)
  const choice = source?.options.find(o => o.value === rule.value)
  return [source?.prompt[lang.value] || source?.key, choice?.label[lang.value] || rule.value].join(' — ')
}

function condition(q: DraftQuestion, value: string): OnboardingCondition {
  return { questionId: q.id, op: q.type === 'multiselect' ? 'includes' : 'equals', value }
}

async function add(source: DraftQuestion) {
  conditions.value.push(condition(source, source.options[0]!.value))
  await nextTick()
  panel.value?.lastElementChild?.querySelector('select')?.focus()
}

async function remove(index: number) {
  conditions.value.splice(index, 1)
  await nextTick()
  panel.value?.focus()
}
</script>

<template>
  <p>{{ t('admin.draft.conditionHint') }}</p>
  <div ref="panel" tabindex="-1" class="space-y-3">
    <p v-if="!conditions.length" class="text-muted-foreground">{{ t('admin.draft.always') }}</p>
    <div v-for="(rule, i) in conditions" :key="i" class="space-y-1">
      <label>
        {{ t('admin.draft.condition', { n: i + 1 }) }}
        <select v-model="conditions[i]" :aria-describedby="'condition-' + i">
          <optgroup v-for="source in sources" :key="source.id" :label="source.prompt[lang] || source.key">
            <option v-for="option in source.options" :key="option.value" :value="condition(source, option.value)">
              {{ option.label[lang] || option.value }}
            </option>
          </optgroup>
        </select>
      </label>
      <p :id="'condition-' + i" class="text-muted-foreground">{{ summary(rule) }}</p>
      <Button variant="ghost" :aria-label="t('admin.draft.removeCondition', { n: i + 1 })" @click="remove(i)">
        {{ t('admin.draft.remove') }}
      </Button>
    </div>
  </div>
  <Button v-if="sources[0]" variant="outline" :disabled="conditions.length >= 100" @click="add(sources[0])">
    {{ t('admin.draft.addCondition') }}
  </Button>
  <p v-else class="text-muted-foreground">{{ t('admin.draft.noSources') }}</p>
</template>

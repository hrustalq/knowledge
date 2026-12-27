<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  CAPABILITY_CATALOGUE, CAPABILITY_FAMILIES, CAPABILITY_IDS, CAPABILITY_INTERESTS, DRAFT_METHODOLOGIES,
  PROFILE_GOALS, type CapabilityId, type DraftQuestion, type DraftRecommendationRules, type Locale,
} from '@knowledge/contracts'
import { TOOL_LABELS } from '@knowledge/contracts/onboarding/tools'
import { simulateRules, type Scenario } from '../model/rule-preview'

const props = defineProps<{
  rules: DraftRecommendationRules
  visible: DraftQuestion[]
  answers: Record<string, string | string[]>
  language: Locale
}>()
const { t } = useI18n()
const tool = ref<CapabilityId>('project-blueprints')
const scenario = reactive<Scenario>({ methods: [...DRAFT_METHODOLOGIES], interests: {}, limits: {} })
const result = computed(() => {
  // A second mapping must never silently overwrite an explicit rejection.
  const keys = props.visible.map(q => q.key).filter(Boolean)
  if (new Set(keys).size !== keys.length) return null
  return simulateRules(props.rules, scenario, props.visible, props.answers)
})
const limits = computed(() => ['platform', 'workspace-policy', 'permission', ...CAPABILITY_CATALOGUE[tool.value].prerequisites])

function label(key: string) {
  return t('admin.rules.' + key, {}, { locale: props.language })
}
</script>

<template>
  <section :lang="language" class="space-y-3 rounded-md bg-muted/50 p-3" aria-labelledby="preview-title">
    <h4 id="preview-title" class="font-medium">{{ label('result') }}</h4>
    <details class="space-y-3">
      <summary class="cursor-pointer underline">{{ label('simulate') }}</summary>
      <p>{{ label('simulateHint') }}</p>
      <label class="block">
        {{ label('goalChoice') }}
        <select v-model="scenario.goal">
          <option :value="undefined">{{ label('goal.default') }}</option>
          <option v-for="key in PROFILE_GOALS" :key="key" :value="key">{{ label('goal.' + key) }}</option>
        </select>
      </label>
      <label class="block">
        {{ label('extra') }}
        <select v-model="scenario.group">
          <option :value="undefined">{{ label('none') }}</option>
          <option v-for="key in CAPABILITY_FAMILIES" :key="key" :value="key">{{ label('family.' + key) }}</option>
        </select>
      </label>
      <fieldset class="min-w-0 space-y-2">
        <legend>{{ label('methods') }}</legend>
        <label v-for="key in DRAFT_METHODOLOGIES" :key="key" class="flex items-center gap-2">
          <input v-model="scenario.methods" type="checkbox" :value="key" />
          {{ label('methodName.' + key) }}
        </label>
      </fieldset>
      <label class="block">
        {{ label('tool') }}
        <select v-model="tool">
          <option v-for="id in CAPABILITY_IDS" :key="id" :value="id">{{ TOOL_LABELS[id][language] }}</option>
        </select>
      </label>
      <label class="block">
        {{ label('choice') }}
        <select v-model="scenario.interests[tool]">
          <option :value="undefined">{{ label('unanswered') }}</option>
          <option v-for="key in CAPABILITY_INTERESTS" :key="key" :value="key">{{ label('interest.' + key) }}</option>
        </select>
      </label>
      <label class="block">
        {{ label('access') }}
        <select v-model="scenario.limits[tool]">
          <option :value="undefined">{{ label('ready') }}</option>
          <option v-for="key in limits" :key="key" :value="key">{{ label('reason.' + key) }}</option>
        </select>
      </label>
    </details>
    <p v-if="!result" role="alert" class="text-destructive">{{ label('duplicate') }}</p>
    <div v-else aria-live="polite" aria-atomic="true" class="space-y-2">
      <p v-if="result.methodology">
        {{ label('method') }} · {{ label('methodName.' + result.methodology) }} — {{ label('source.' + result.methodSource) }}
      </p>
      <p v-else-if="result.unavailableMethod">
        {{ label('methodName.' + result.unavailableMethod) }} — {{ label('unavailableMethod') }}
      </p>
      <p v-else>{{ label('noMethod') }}</p>
      <ol v-if="result.suggestions.length" class="list-decimal space-y-1 pl-5">
        <li v-for="item in result.suggestions" :key="item.capabilityId">
          {{ TOOL_LABELS[item.capabilityId][language] }} — {{ label('source.' + item.source) }}
        </li>
      </ol>
      <p v-else>{{ label('empty') }}</p>
      <template v-if="result.excluded.length">
        <h5 class="font-medium">{{ label('excluded') }}</h5>
        <ul class="space-y-1">
          <li v-for="item in result.excluded" :key="item.capabilityId">
            {{ TOOL_LABELS[item.capabilityId][language] }} — {{ label('reason.' + item.reason) }}
            <template v-if="item.requires">
              <span v-if="item.reason !== 'dependency'"> · {{ label('reason.dependency') }}</span>
              · {{ TOOL_LABELS[item.requires][language] }}
              <span v-if="item.dependencyReason">({{ label('reason.' + item.dependencyReason) }})</span>
            </template>
          </li>
        </ul>
      </template>
    </div>
  </section>
</template>

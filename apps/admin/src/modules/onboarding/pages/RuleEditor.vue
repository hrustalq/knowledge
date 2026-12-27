<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  CAPABILITY_IDS, DRAFT_METHODOLOGIES, DRAFT_PRIORITIES,
  type DraftRecommendationRules, type Locale,
} from '@knowledge/contracts'
import { TOOL_LABELS } from '@knowledge/contracts/onboarding/tools'

defineProps<{ step: 'presets' | 'rules' }>()
const rules = defineModel<DraftRecommendationRules>({ required: true })
const { t, locale } = useI18n()
const selectedPreset = ref(0)
const selectedGroup = ref(0)
const selectedTool = ref(0)
const preset = computed(() => rules.value.presets[selectedPreset.value]!)
const group = computed(() => rules.value.groups[selectedGroup.value]!)
const priority = computed(() => rules.value.priorities[selectedTool.value]!)
</script>

<template>
  <p class="text-muted-foreground">{{ t('admin.rules.previewOnly') }}</p>
  <template v-if="step === 'presets'">
    <label class="block">
      {{ t('admin.rules.preset') }}
      <select v-model="selectedPreset">
        <option v-for="(item, i) in rules.presets" :key="item.key" :value="i">{{ t(`admin.rules.goal.${item.key}`) }}</option>
      </select>
    </label>
    <p>{{ t('admin.rules.presetHint') }}</p>
    <label class="block">
      {{ t('admin.rules.method') }}
      <select v-model="preset.methodology">
        <option :value="null">{{ t(preset.key === 'default' ? 'admin.rules.none' : 'admin.rules.inherit') }}</option>
        <option v-for="id in DRAFT_METHODOLOGIES" :key="id" :value="id">{{ t(`admin.rules.methodName.${id}`) }}</option>
      </select>
    </label>
    <fieldset class="min-w-0">
      <legend class="mb-2 font-medium">{{ t('admin.rules.include') }}</legend>
      <div class="grid gap-2 sm:grid-cols-2">
        <label v-for="row in rules.groups" :key="row.family" class="flex items-center gap-2">
          <input v-model="preset.groups" type="checkbox" :value="row.family" />
          {{ t(`admin.rules.family.${row.family}`) }} ({{ row.capabilities.length }})
        </label>
      </div>
    </fieldset>
  </template>
  <template v-else>
    <p>{{ t('admin.rules.orderHint') }}</p>
    <div class="grid gap-3 sm:grid-cols-2">
      <label class="min-w-0">
        {{ t('admin.rules.tool') }}
        <select v-model="selectedTool">
          <option v-for="(row, i) in rules.priorities" :key="row.capabilityId" :value="i">
            {{ TOOL_LABELS[row.capabilityId][locale as Locale] }}
          </option>
        </select>
      </label>
      <label class="min-w-0">
        {{ t('admin.rules.priority') }}
        <select v-model="priority.priority">
          <option v-for="rank in DRAFT_PRIORITIES" :key="rank" :value="rank">{{ t(`admin.rules.rank.${rank}`) }}</option>
        </select>
      </label>
    </div>
    <label class="block">
      {{ t('admin.rules.group') }}
      <select v-model="selectedGroup">
        <option v-for="(row, i) in rules.groups" :key="row.family" :value="i">
          {{ t(`admin.rules.family.${row.family}`) }}
        </option>
      </select>
    </label>
    <p>{{ t('admin.rules.groupHint') }}</p>
  </template>
  <fieldset class="min-w-0 border-t">
    <legend class="py-2 font-medium">
      {{ t(step === 'rules' ? 'admin.rules.members' : 'admin.rules.direct') }}
    </legend>
    <div class="grid gap-2 sm:grid-cols-2">
      <label v-for="id in CAPABILITY_IDS" :key="id" class="flex items-center gap-2">
        <input v-if="step === 'rules'" v-model="group.capabilities" type="checkbox" :value="id" />
        <input v-else v-model="preset.capabilities" type="checkbox" :value="id" />
        {{ TOOL_LABELS[id][locale as Locale] }}
      </label>
    </div>
  </fieldset>
</template>

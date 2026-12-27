<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  SUPPORTED_LOCALES, WORKSPACE_ONBOARDING_LIMITS as limits, isOnboardingResource,
  type CapabilityId, type WorkspaceOnboardingContent,
} from '@knowledge/contracts'
import { TOOL_LABELS } from '@knowledge/contracts/onboarding/tools'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { Textarea } from '@knowledge/ui/textarea'

const { t, locale } = useI18n()
const lang = computed(() => locale.value === 'ru' ? 'ru' : 'en')
const content = defineModel<WorkspaceOnboardingContent>({ required: true })
const props = defineProps<{ capabilities: CapabilityId[] }>()
const groups = ['resources', 'tasks', 'questions'] as const
type Group = typeof groups[number]
const fields = ref<HTMLElement>()
const attempted = ref(false)

function focus(id: string) {
  void nextTick(() => fields.value?.querySelector<HTMLElement>('#' + id)?.focus())
}

function add(group: Group) {
  const label = { en: '', ru: '' }
  const rows = content.value
  const index = rows[group].length
  if (index >= limits[group]) return
  if (group === 'resources') rows.resources.push({ label, url: '' })
  if (group === 'questions') rows.questions.push({ label })
  const capabilityId = props.capabilities[0]
  if (group === 'tasks' && capabilityId) rows.tasks.push({ label, capabilityId })
  focus(group + index + lang.value)
}

function remove(group: Group, index: number) {
  content.value[group].splice(index, 1)
  focus('add-' + group)
}

function missing(label: WorkspaceOnboardingContent['welcome']) {
  return !label.en.trim() && !label.ru.trim()
}

const untranslated = computed(() => {
  const { welcome, resources, tasks, questions } = content.value
  const copies = [welcome, ...[...resources, ...tasks, ...questions].map(row => row.label)]
  return copies.some(copy => !!copy.en.trim() !== !!copy.ru.trim())
})

async function validate() {
  attempted.value = true
  await nextTick()
  const invalid = fields.value?.querySelector<HTMLElement>('[aria-invalid="true"]')
  invalid?.focus()
  return !invalid
}
defineExpose({ validate })
</script>

<template>
  <div ref="fields" class="space-y-6">
    <fieldset class="min-w-0 space-y-2">
      <legend class="font-semibold">{{ t('workspaceOnboarding.welcome') }}</legend>
      <div class="grid gap-3 sm:grid-cols-2">
        <label v-for="code in SUPPORTED_LOCALES" :key="code" class="min-w-0 space-y-1 text-sm">
          <span>{{ t(`workspaceOnboarding.${code}`) }}</span>
          <Textarea v-model="content.welcome[code]" :lang="code" :maxlength="limits.welcome" rows="3" />
        </label>
      </div>
    </fieldset>
    <section v-for="group in groups" :key="group" class="space-y-3 border-t pt-4">
      <h2 class="font-semibold">{{ t(`workspaceOnboarding.${group}`) }} · {{ content[group].length }}/{{ limits[group] }}</h2>
      <p class="max-w-prose text-sm text-muted-foreground">{{ t(`workspaceOnboarding.${group}Hint`) }}</p>
      <fieldset v-for="(entry, i) in content[group]" :key="i" class="min-w-0 space-y-3 rounded-lg border p-3 text-sm">
        <legend class="px-1 font-medium">{{ t(`workspaceOnboarding.${group}Item`, { n: i + 1 }) }}</legend>
        <div class="grid gap-3 sm:grid-cols-2">
          <label v-for="code in SUPPORTED_LOCALES" :key="code" class="min-w-0 space-y-1">
            <span>{{ t(`workspaceOnboarding.${code}`) }}</span>
            <Input :id="group + i + code" v-model="entry.label[code]" :lang="code" :maxlength="limits.label"
              :aria-invalid="attempted && missing(entry.label)" :aria-describedby="attempted && missing(entry.label) ? group + i + 'error' : undefined" />
          </label>
        </div>
        <p v-if="attempted && missing(entry.label)" :id="group + i + 'error'" class="text-destructive">{{ t('workspaceOnboarding.required') }}</p>
        <label v-if="'url' in entry" class="block space-y-1">
          <span>{{ t('workspaceOnboarding.url') }}</span>
          <Input v-model="entry.url" type="url" :maxlength="limits.url" :aria-invalid="attempted && !isOnboardingResource(entry.url)" />
          <span v-if="attempted && !isOnboardingResource(entry.url)" class="text-destructive">{{ t('workspaceOnboarding.invalidUrl') }}</span>
        </label>
        <label v-if="'capabilityId' in entry" class="block space-y-1">
          <span>{{ t('workspaceOnboarding.tool') }}</span>
          <select v-model="entry.capabilityId" class="block w-full min-w-0 rounded-md border bg-background p-2"
            :aria-invalid="!capabilities.includes(entry.capabilityId)">
            <option v-if="!capabilities.includes(entry.capabilityId)" disabled :value="entry.capabilityId">{{ t('workspaceOnboarding.blocked') }}</option>
            <option v-for="id in capabilities" :key="id" :value="id">{{ TOOL_LABELS[id][lang] }}</option>
          </select>
          <span v-if="!capabilities.includes(entry.capabilityId)" class="text-destructive">{{ t('workspaceOnboarding.restricted') }}</span>
        </label>
        <Button type="button" size="sm" variant="ghost" @click="remove(group, i)">{{ t('workspaceOnboarding.remove') }}</Button>
      </fieldset>
      <Button :id="'add-' + group" type="button" size="sm" variant="outline"
        :disabled="content[group].length >= limits[group] || (group === 'tasks' && !capabilities.length)" @click="add(group)">
        {{ t(`workspaceOnboarding.${group}Add`) }}
      </Button>
    </section>
    <p v-if="untranslated" role="status" class="text-sm text-muted-foreground">{{ t('workspaceOnboarding.incomplete') }}</p>
  </div>
</template>

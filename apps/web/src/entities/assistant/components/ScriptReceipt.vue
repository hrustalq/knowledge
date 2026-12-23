<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { SkillScriptOutcome } from '@knowledge/contracts'

defineProps<{ outcome: SkillScriptOutcome }>()
const { t } = useI18n()
const streams = ['stdout', 'stderr'] as const
</script>

<template>
  <details class="min-w-0 space-y-2 border-l pl-3 text-ui">
    <summary class="cursor-pointer rounded-sm focus-visible:ring-3 focus-visible:ring-ring">
      {{ t('scriptAccess.result') }} ·
      <template v-if="outcome.status === 'exit'">{{ t('scriptAccess.exit', { code: outcome.exitCode }) }}</template>
      <template v-else-if="outcome.status === 'unavailable'">{{ t(`scriptAccess.${outcome.reason}`) }}</template>
      <template v-else>{{ t(`scriptAccess.outcomes.${outcome.status}`) }}</template>
    </summary>
    <p class="text-muted-foreground">{{ t('scriptAccess.untrusted') }}</p>
    <template v-if="outcome.status === 'exit' || outcome.status === 'timeout'">
      <div v-for="name in streams" :key="name">
        <p>{{ name }} <span v-if="outcome[name].truncated">· {{ t('scriptAccess.truncated') }}</span></p>
        <pre tabindex="0" :aria-label="name"
          class="max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2 text-xs [overflow-wrap:anywhere] focus-visible:ring-3 focus-visible:ring-ring">{{ outcome[name].text }}</pre>
      </div>
    </template>
  </details>
</template>

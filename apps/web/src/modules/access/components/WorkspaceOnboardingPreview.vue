<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { CapabilityId, Locale, WorkspaceOnboardingContent } from '@knowledge/contracts'
import { TOOL_LABELS } from '@knowledge/contracts/onboarding/tools'

defineProps<{ content: WorkspaceOnboardingContent; lang: Locale; capabilities: CapabilityId[] }>()
const { t } = useI18n()
const groups = ['resources', 'tasks', 'questions'] as const
</script>

<template>
  <div class="space-y-3 text-sm [overflow-wrap:anywhere]">
    <p v-if="content.welcome.en || content.welcome.ru" class="whitespace-pre-wrap" :lang="lang">
      {{ content.welcome[lang].trim() || t('workspaceOnboarding.missing') }}
    </p>
    <template v-for="group in groups" :key="group">
      <div v-if="content[group].length">
        <h4 class="font-medium">{{ t(`workspaceOnboarding.${group}`) }}</h4>
        <ul class="list-disc space-y-1 pl-5">
          <li v-for="(entry, i) in content[group]" :key="i">
            <span :lang="lang">{{ entry.label[lang].trim() || t('workspaceOnboarding.missing') }}</span>
            <span v-if="'url' in entry" class="block text-muted-foreground">{{ entry.url }}</span>
            <span v-else-if="'capabilityId' in entry" class="block text-muted-foreground">
              {{ TOOL_LABELS[entry.capabilityId][lang] }}
              <strong v-if="!capabilities.includes(entry.capabilityId)" class="text-destructive">{{ t('workspaceOnboarding.blocked') }}</strong>
            </span>
            <span v-else class="block text-muted-foreground">{{ t('workspaceOnboarding.private') }}</span>
          </li>
        </ul>
      </div>
    </template>
    <p v-if="!content.welcome.en && !content.welcome.ru && !groups.some(g => content[g].length)" class="text-muted-foreground">
      {{ t('workspaceOnboarding.empty') }}
    </p>
  </div>
</template>

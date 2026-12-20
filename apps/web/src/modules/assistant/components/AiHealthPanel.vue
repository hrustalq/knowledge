<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { useQuery } from '@tanstack/vue-query'
import { ArrowRight, RefreshCw } from 'lucide-vue-next'
import { AI_HEALTH_CHECKS, type AiHealthResponse } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { getWorkspaceId } from '@/shared/api/api'
import { apiQueryOptions } from '@/shared/api/queries'
import { formatDateTime, formatList } from '@/shared/utils/format'

const { t } = useI18n()
const { data, isFetching, isError, isPaused, refetch } = useQuery({
  ...apiQueryOptions('/v1/ai/health', { query: { workspaceId: getWorkspaceId() } }),
  refetchOnMount: 'always',
  retry: false,
})
const report = computed(() => data.value as AiHealthResponse | undefined)
const destinations = { noProvider: 'config', fallback: 'agents', missingTools: 'plugins' }
const groups = computed(() => AI_HEALTH_CHECKS.map(check => ({
  check,
  rows: report.value?.findings.filter(row => row.check === check) ?? [],
})).filter(group => group.rows.length))
const blocked = computed(() => groups.value.find(group => group.check === 'noProvider')?.rows.length ?? 0)
</script>

<template>
  <div class="space-y-6 text-sm [overflow-wrap:anywhere]">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div role="status" class="space-y-1">
        <p v-if="isFetching" class="font-medium">{{ t('ai.health.checking') }}</p>
        <p v-else-if="report && !isError && !isPaused" class="font-medium tabular-nums">
          {{ t('ai.health.counts', { agents: report.checkedAgents, blocked, warnings: report.findings.length - blocked }) }}
        </p>
        <p v-if="report" class="text-muted-foreground">
          {{ t('ai.health.last') }}
          <time :datetime="report.checkedAt" class="whitespace-nowrap">{{ formatDateTime(report.checkedAt) }}</time>
        </p>
      </div>
      <Button variant="outline" class="max-sm:min-h-11" :disabled="isFetching" @click="refetch()">
        <RefreshCw aria-hidden="true" />
        {{ isError || isPaused ? t('common.retry') : t('ai.health.refresh') }}
      </Button>
    </div>

    <p v-if="isError || isPaused" role="alert" class="text-destructive">{{ t('ai.health.failed') }}</p>
    <template v-else-if="report && !isFetching">
      <p v-if="!groups.length" class="text-muted-foreground">{{ t('ai.health.clear') }}</p>
      <section v-for="{ check, rows } in groups" :key="check" :aria-labelledby="check" class="border-t pt-4">
        <div class="flex flex-wrap items-center justify-between gap-x-4">
          <h2 :id="check" class="text-base font-semibold" :class="check === 'noProvider' ? 'text-panel-caution-ink' : 'text-panel-warning-ink'">
            {{ t(`ai.health.${check}.title`) }}
          </h2>
          <RouterLink
            :to="`/settings/ai/${destinations[check]}`"
            class="inline-flex min-h-11 items-center gap-1 font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            {{ t(`ai.health.${check}.fix`) }}
            <ArrowRight class="size-4" aria-hidden="true" />
          </RouterLink>
        </div>
        <p class="kn-measure text-muted-foreground">{{ t(`ai.health.${check}.impact`) }}</p>
        <ul class="mt-2 divide-y">
          <li v-for="row in rows" :key="row.agentKey" class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2">
            <div>
              <span class="font-medium">{{ row.agentName }}</span>
              <span class="ml-2 text-muted-foreground">
                {{ row.methodology ? t('ai.health.methodology', { name: row.methodology }) : t('ai.health.workspace') }}
                <template v-if="row.projects.length"> · {{ formatList(row.projects) }}</template>
              </span>
            </div>
            <code v-if="row.evidence.length" class="text-ui">{{ formatList(row.evidence) }}</code>
          </li>
        </ul>
      </section>
    </template>
  </div>
</template>

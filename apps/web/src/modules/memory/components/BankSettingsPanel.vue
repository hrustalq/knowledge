<script setup lang="ts">
/**
 * A bank's profile, its resolved settings and what is queued on it: one
 * read-only page over `/profile`, `/settings` and `/operations`. The memory
 * API and the MCP toolset are the writers; nothing here edits a bank.
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import type { MemoryBankProfile, MemoryBankSettings, MemoryOperationListResponse } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { formatDateTime, formatRelative } from '@/shared/utils/format'
import { Badge } from '@knowledge/ui/badge'
import { PageState } from '@knowledge/ui/layout'

const props = defineProps<{ bankId: string }>()

const OPERATIONS = 20

const { t } = useI18n()

const profileQuery = useQuery(
  computed(() => apiQueryOptions('/v1/memory/banks/{id}/profile', { path: { id: props.bankId } })),
)
const settingsQuery = useQuery(
  computed(() => apiQueryOptions('/v1/memory/banks/{id}/settings', { path: { id: props.bankId } })),
)
const operationsQuery = useQuery(
  computed(() => apiQueryOptions('/v1/memory/banks/{id}/operations', { path: { id: props.bankId }, query: { limit: OPERATIONS } })),
)

const profile = computed(() => profileQuery.data.value as MemoryBankProfile | undefined)
const settings = computed(() => settingsQuery.data.value as MemoryBankSettings | undefined)
const operations = computed(() => operationsQuery.data.value as MemoryOperationListResponse | undefined)

const pending = computed(() => profileQuery.isPending.value || settingsQuery.isPending.value)
const failed = computed(() => (profileQuery.isError.value && !profile) || (settingsQuery.isError.value && !settings))

/** `-1` is "no cap" on every budget field. */
const cap = (n: number) => (n < 0 ? t('memory.settings.noCap') : String(n))
const orDash = (text: string) => text.trim() || '—'
</script>

<template>
  <div class="space-y-6">
    <PageState v-if="pending" state="loading" :rows="4" row-class="h-11" />
    <PageState v-else-if="failed" state="error" :error="profileQuery.error.value ?? settingsQuery.error.value" />

    <template v-else-if="profile && settings">
      <section aria-labelledby="bank-profile" class="space-y-3">
        <h2 id="bank-profile" class="text-base font-semibold">{{ t('memory.settings.profileTitle') }}</h2>
        <dl class="divide-y rounded-md border">
          <div class="grid gap-1 px-3 py-2 sm:grid-cols-[14rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
            <dt class="text-xs text-muted-foreground">{{ t('memory.settings.name') }}</dt>
            <dd class="min-w-0 text-sm break-words">{{ profile.name }}</dd>
          </div>
          <div class="grid gap-1 px-3 py-2 sm:grid-cols-[14rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
            <dt class="text-xs text-muted-foreground">{{ t('memory.settings.mission') }}</dt>
            <dd class="kn-measure min-w-0 text-sm break-words whitespace-pre-wrap">{{ orDash(profile.mission) }}</dd>
          </div>
          <div class="grid gap-1 px-3 py-2 sm:grid-cols-[14rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
            <dt class="text-xs text-muted-foreground">{{ t('memory.settings.disposition') }}</dt>
            <dd class="min-w-0 text-sm">{{ t('memory.settings.dispositionValue', settings.disposition) }}</dd>
          </div>
        </dl>
      </section>

      <section aria-labelledby="bank-settings" class="space-y-3">
        <h2 id="bank-settings" class="text-base font-semibold">{{ t('memory.settings.settingsTitle') }}</h2>
        <dl class="divide-y rounded-md border">
          <div class="grid gap-1 px-3 py-2 sm:grid-cols-[14rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
            <dt class="text-xs text-muted-foreground">{{ t('memory.settings.observations') }}</dt>
            <dd class="min-w-0 text-sm">{{ settings.enableObservations ? t('memory.settings.on') : t('memory.settings.off') }}</dd>
          </div>
          <div class="grid gap-1 px-3 py-2 sm:grid-cols-[14rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
            <dt class="text-xs text-muted-foreground">{{ t('memory.settings.observationsMission') }}</dt>
            <dd class="kn-measure min-w-0 text-sm break-words whitespace-pre-wrap">{{ orDash(settings.observationsMission) }}</dd>
          </div>
          <div class="grid gap-1 px-3 py-2 sm:grid-cols-[14rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
            <dt class="text-xs text-muted-foreground">{{ t('memory.settings.reflectMission') }}</dt>
            <dd class="kn-measure min-w-0 text-sm break-words whitespace-pre-wrap">{{ orDash(settings.reflectMission) }}</dd>
          </div>
          <div class="grid gap-1 px-3 py-2 sm:grid-cols-[14rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
            <dt class="text-xs text-muted-foreground">{{ t('memory.settings.maxObservations') }}</dt>
            <dd class="min-w-0 text-sm tabular-nums">{{ cap(settings.maxObservationsPerScope) }}</dd>
          </div>
          <div class="grid gap-1 px-3 py-2 sm:grid-cols-[14rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
            <dt class="text-xs text-muted-foreground">{{ t('memory.settings.sourceTokens') }}</dt>
            <dd class="min-w-0 text-sm tabular-nums">{{ cap(settings.consolidationSourceFactsMaxTokens) }}</dd>
          </div>
          <div class="grid gap-1 px-3 py-2 sm:grid-cols-[14rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
            <dt class="text-xs text-muted-foreground">{{ t('memory.settings.sourceTokensPerObservation') }}</dt>
            <dd class="min-w-0 text-sm tabular-nums">{{ cap(settings.consolidationSourceFactsMaxTokensPerObservation) }}</dd>
          </div>
          <div class="grid gap-1 px-3 py-2 sm:grid-cols-[14rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
            <dt class="text-xs text-muted-foreground">{{ t('memory.settings.strategies') }}</dt>
            <dd class="min-w-0 text-sm tabular-nums">{{ settings.consolidationStrategies.length }}</dd>
          </div>
        </dl>
      </section>

      <section aria-labelledby="bank-operations" class="space-y-3">
        <h2 id="bank-operations" class="text-base font-semibold">{{ t('memory.settings.operationsTitle') }}</h2>
        <PageState v-if="operationsQuery.isPending.value" state="loading" :rows="2" row-class="h-10" />
        <PageState v-else-if="operationsQuery.isError.value && !operations" state="error" :error="operationsQuery.error.value" />
        <p v-else-if="!operations?.operations.length" class="text-sm text-muted-foreground">{{ t('memory.settings.operationsEmpty') }}</p>
        <ul v-else class="divide-y rounded-md border">
          <li v-for="op in operations.operations" :key="op.id" class="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-3 py-2 text-sm">
            <span class="font-mono text-ui break-all">{{ op.operationType }}</span>
            <Badge :variant="op.status === 'failed' ? 'destructive' : 'outline'" class="font-normal">{{ t(`memory.operations.status.${op.status}`) }}</Badge>
            <time :datetime="op.createdAt" :title="formatDateTime(op.createdAt)" class="ml-auto text-xs text-muted-foreground">{{ formatRelative(op.createdAt) }}</time>
            <p v-if="op.errorMessage" class="w-full text-xs break-words text-muted-foreground">{{ op.errorMessage }}</p>
          </li>
        </ul>
      </section>
    </template>
  </div>
</template>

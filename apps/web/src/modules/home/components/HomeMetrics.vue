<script setup lang="ts">
// The home's numbers (#1243): one list, each cell a link to the list
// that number counts. A metric the caller may not see is absent, not a zero.
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import type { HomeMetrics } from '@knowledge/contracts'
import { formatNumber, formatPercent } from '@/shared/utils/format'
import { VERIFICATION_MARK_CLASS } from '@/entities/document'

const props = defineProps<{ metrics: HomeMetrics }>()
const { t } = useI18n()

interface Cell {
  key: string
  label: string
  value: string
  hint: string
  to: string
  /** The verification diamond's fill (the tree's mark): decay reads as trust state, not as one more count. */
  mark?: string
  /** The value in the warning ink: something to act on. */
  warn?: boolean
}

const cells = computed<Cell[]>(() => {
  const m = props.metrics
  const n = (v: number) => formatNumber(v)
  const out: Cell[] = [{ key: 'pages', label: t('home.metrics.pages'), value: n(m.pages), hint: t('home.metrics.pagesHint'), to: '/documents' }]
  if (m.verified !== null) {
    out.push({
      key: 'verified',
      label: t('home.metrics.verified'),
      // Whole percent: a tenth is noise on a share people scan.
      value: formatPercent(m.pages === 0 ? 0 : Math.round((m.verified / m.pages) * 100) / 100),
      mark: 'bg-panel-tip',
      hint: t('home.metrics.verifiedHint', { n: n(m.verified) }, m.verified),
      to: '/knowledge-health',
    })
  }
  if (m.stale !== null) {
    out.push({
      key: 'stale',
      label: t('home.metrics.stale'),
      value: n(m.stale),
      hint: t('home.metrics.staleHint'),
      to: '/knowledge-health?filter=stale',
      mark: m.stale > 0 ? 'bg-panel-warning' : 'bg-muted-foreground/40',
      warn: m.stale > 0,
    })
  }
  if (m.openMergeRequests !== null) {
    out.push({
      key: 'mrs',
      label: t('home.metrics.openChanges'),
      value: n(m.openMergeRequests),
      hint: t('home.metrics.openChangesHint'),
      to: '/merge-requests',
    })
  }
  if (m.unansweredSearches !== null) {
    out.push({
      key: 'searches',
      label: t('home.metrics.unanswered'),
      value: n(m.unansweredSearches),
      hint: t('home.metrics.unansweredHint', { n: m.searchDays }),
      to: '/analytics',
    })
  }
  return out
})
</script>

<template>
  <ul class="grid min-h-full auto-rows-fr @lg:grid-cols-2">
    <li v-for="cell in cells" :key="cell.key">
      <RouterLink
        :to="cell.to"
        :title="cell.hint"
        class="flex h-full min-h-9 items-center gap-2 px-4 text-sm outline-none hover:bg-accent/50 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span class="flex min-w-0 flex-col">
          <span class="flex items-center gap-2">
            <span v-if="cell.mark" :class="[VERIFICATION_MARK_CLASS, cell.mark]" aria-hidden="true" />
            {{ cell.label }}
          </span>
          <span class="sr-only text-xs text-muted-foreground @lg:not-sr-only in-[[data-size=tall]]:not-sr-only">{{ cell.hint }}</span>
        </span>
        <span class="ml-auto font-semibold tabular-nums @lg:text-lg" :class="cell.warn ? 'text-panel-warning-ink' : ''">{{ cell.value }}</span>
      </RouterLink>
    </li>
  </ul>
</template>

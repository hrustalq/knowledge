<script setup lang="ts">
/**
 * A page's `component:` block that resolved to no code connector (#236).
 *
 * A shared code index can answer a declaration without a publishing connector.
 * Check the same query the Used by rail reads before displaying a warning.
 * Also covers a declaration that resolved but names paths no file matches
 * at the indexed head (phase 6). Renders nothing when the page declares no
 * component, or when its declaration resolved and every path still exists.
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { TriangleAlert } from 'lucide-vue-next'
import type { ComponentDeclarationView } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'

const props = defineProps<{ documentId: string }>()
const { t } = useI18n()

const query = useQuery(
  computed(() => apiQueryOptions('/v1/documents/{id}/component', { path: { id: props.documentId } })),
)
const declaration = computed(() => query.data.value as ComponentDeclarationView | null | undefined)
const usages = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/documents/{id}/component/usages', { path: { id: props.documentId } }),
  enabled: !!declaration.value?.warning,
})))
const unresolved = computed(() => usages.isError.value || usages.data.value?.indexStatus === 'unresolved')
const missing = computed(() => (declaration.value?.warning ? [] : (declaration.value?.missingPaths ?? [])))
</script>

<template>
  <p
    v-if="declaration?.warning && unresolved"
    role="status"
    class="flex items-start gap-2 rounded-md border kn-callout-warning px-3 py-2 text-xs"
  >
    <TriangleAlert class="mt-0.5 size-3.5 shrink-0 text-panel-warning-ink" aria-hidden="true" />
    <span>
      <span class="font-medium">{{ t('component.notice.title') }}</span>
      {{ t(`component.notice.${declaration.warning}`, { repository: declaration.repository ?? '' }) }}
    </span>
  </p>
  <p
    v-else-if="missing.length > 0"
    role="status"
    class="flex items-start gap-2 rounded-md border kn-callout-warning px-3 py-2 text-xs"
  >
    <TriangleAlert class="mt-0.5 size-3.5 shrink-0 text-panel-warning-ink" aria-hidden="true" />
    <span>
      <span class="font-medium">{{ t('component.notice.missingTitle') }}</span>
      {{ t('component.notice.missing', { paths: missing.join(', ') }) }}
    </span>
  </p>
</template>

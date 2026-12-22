<script setup lang="ts">
/**
 * The pages that link this operation (#78): use cases that IMPLEMENTS it,
 * guides that DESCRIBES it, services that DEPENDS_ON it. The same answer the
 * agent gets from `knowledge_get_api_operation` — a capability for one and not
 * the other would be unfinished. Each row says what kind of fact it is
 * (frontmatter, explicit, inferred…), because a deterministic link and an
 * inferred one do not deserve the same trust.
 *
 * Empty, it teaches the one way in: the key, ready to paste into a page's
 * `relations:`.
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { Check, Copy } from 'lucide-vue-next'
import type { ApiOperationInfo, EntityNeighborsResponse } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { useCopy } from '@/shared/composables/use-copy'
import { Button } from '@knowledge/ui/button'

const props = defineProps<{ workspaceId: string; operation: ApiOperationInfo }>()
const { t } = useI18n()
const { state: copyState, copy } = useCopy()

const neighbors = useQuery(computed(() => {
  const options = apiQueryOptions('/v1/entities/{key}/neighbors', {
    path: { key: props.operation.entityKey },
    query: { workspaceId: props.workspaceId, depth: '1' },
  })
  // A revision can retain the same operation key. Keep its reads separate.
  return { ...options, queryKey: [...options.queryKey, props.operation.revisionId] }
}))
const links = computed(() =>
  ((neighbors.data.value as EntityNeighborsResponse | undefined)?.edges ?? []).filter(
    (e) => e.documentId !== props.operation.documentId,
  ),
)
const snippet = computed(() => `relations:\n  - type: IMPLEMENTS\n    target: "${props.operation.entityKey}"`)
</script>

<template>
  <!-- Opens on the card's section band (`kn-op-section-title`, ApiOperationDetail). -->
  <section>
    <h4 class="kn-op-section-title">
      {{ t('apiRef.linked.title') }}<span v-if="links.length" class="kn-op-count">{{ links.length }}</span>
    </h4>
    <div class="kn-op-pad">
      <p v-if="neighbors.isPending.value" role="status" class="text-sm text-muted-foreground">{{ t('apiRef.linked.loading') }}</p>
      <div v-else-if="neighbors.isError.value" role="alert" class="flex flex-wrap items-center gap-2 text-sm">
        {{ t('apiRef.linked.failed') }}
        <Button variant="outline" size="sm" @click="neighbors.refetch()">{{ t('common.retry') }}</Button>
      </div>
      <ul v-else-if="links.length" class="divide-y">
        <li v-for="e in links" :key="`${e.documentId}${e.relationType}`" class="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2.5 first:pt-0">
          <code class="w-28 shrink-0 font-mono text-xs text-muted-foreground">{{ e.relationType }}</code>
          <RouterLink :to="`/documents/${e.documentId}`" class="min-w-0 flex-1 text-sm font-medium [overflow-wrap:anywhere] text-primary underline-offset-4 hover:underline">
            {{ e.documentTitle }}
          </RouterLink>
          <span class="text-ui text-muted-foreground">{{ t(`assistant.provenance.fact.${e.extractor}`) }}</span>
        </li>
      </ul>
      <div v-else class="space-y-3 rounded-lg border border-dashed p-4">
        <p class="text-sm leading-relaxed text-[color-mix(in_oklab,var(--foreground)_75%,var(--card))]">{{ t('apiRef.linked.empty') }}</p>
        <pre class="overflow-x-auto rounded-md border bg-[color-mix(in_oklab,var(--foreground)_4%,var(--card))] px-3 py-2.5 font-mono text-ui leading-relaxed">{{ snippet }}</pre>
        <Button variant="outline" size="sm" @click="copy(operation.entityKey)">
          <Check v-if="copyState === 'copied'" class="size-3.5" />
          <Copy v-else class="size-3.5" />
          {{ copyState === 'copied' ? t('apiRef.linked.copied') : copyState === 'failed' ? t('apiRef.linked.copyFailed') : t('apiRef.linked.copyKey') }}
        </Button>
      </div>
    </div>
  </section>
</template>

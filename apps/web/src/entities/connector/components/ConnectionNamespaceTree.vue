<script setup lang="ts">
/**
 * The namespace half of the link step (#1687, docs/features/91 § What a
 * person sees): one level of a GitLab group tree or a GitHub account list per
 * request, opened only where the person asks.
 *
 * An instance is one level: the roots when `parent` is null, a node's direct
 * children otherwise. A child instance mounts only while its parent row is
 * expanded, so nothing below the root is fetched before it is asked for. A
 * row is one button: it selects the node for the right pane and, where
 * upstream proved children, toggles that level. Collapsing keeps the choice.
 *
 * The root instance reports `listable`, because the step owns the layout and
 * falls back to today's flat listing when this kind has no tree.
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { ChevronRight, Loader2 } from 'lucide-vue-next'
import type { ConnectionNamespace, ConnectionNamespacesResponse, ConnectorKind } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { drawsExpander, nodeKey } from '../model/namespace-tree'

const props = withDefaults(
  defineProps<{
    connectionId: string
    kind: ConnectorKind
    /** The level to read: `null` for the roots, a node id for its direct children. */
    parent?: string | null
    /** Nesting depth, for indentation only. */
    depth?: number
  }>(),
  { parent: null, depth: 0 },
)
/**
 * The selected node itself, not its id: the link step needs the node's `type`
 * and `label` to offer **Link this group/org** and to name the scope it opens,
 * and a second lookup by id would go stale the moment **All repositories**
 * resets the choice (#1690, decision 2). Every level shares this one model.
 */
const selected = defineModel<ConnectionNamespace | null>('selected', { required: true })
const emit = defineEmits<{ listable: [boolean] }>()

const { t } = useI18n()
const isRoot = computed(() => props.parent === null)

/**
 * One request per level, keyed by the connection, the kind and the parent it
 * was asked under — the same shape the step selects a namespace from.
 */
const level = useQuery(
  computed(() => {
    const query: { kind: ConnectorKind; parent?: string } = { kind: props.kind }
    if (props.parent !== null) query.parent = props.parent
    return {
      ...apiQueryOptions('/v1/connections/{id}/namespaces', { path: { id: props.connectionId }, query }),
      queryKey: ['namespaces', props.connectionId, props.kind, props.parent],
    }
  }),
)
const answer = computed(() => level.data.value as ConnectionNamespacesResponse | undefined)
const rows = computed(() => answer.value?.namespaces ?? [])
/** A kind with no tree draws nothing; the step keeps its flat listing. */
const shows = computed(() => answer.value?.listable !== false)

/**
 * Upstream's words for the level that failed; a transport failure says so in
 * the app's own words. Either way the level renders it and the rest of the
 * tree — and the flat list beside it — stays usable.
 */
const errorText = computed(() => {
  const upstream = answer.value?.error
  if (upstream) return t('connectors.link.tree.levelError', { error: upstream })
  if (level.isError.value) return t('connectors.link.tree.levelError', { error: errorMessage(level.error.value, t) })
  return null
})

watch(
  () => answer.value?.listable,
  (listable) => {
    if (isRoot.value && listable !== undefined) emit('listable', listable)
  },
  { immediate: true },
)

/** Expanded rows of this level; a collapsed row keeps its cached answer in the query cache. */
const expanded = ref(new Set<string>())

/** Selecting a row also opens it where it has children; collapsing keeps it selected. */
function choose(node: ConnectionNamespace) {
  selected.value = node
  if (!drawsExpander(node)) return
  const next = new Set(expanded.value)
  if (next.has(node.id)) next.delete(node.id)
  else next.add(node.id)
  expanded.value = next
}
</script>

<template>
  <component :is="isRoot ? 'nav' : 'div'" v-if="shows" :aria-label="isRoot ? t('connectors.link.tree.label') : undefined" class="max-h-64 overflow-y-auto rounded-lg border p-1.5">
    <ul class="space-y-0.5">
      <li v-if="isRoot">
        <button
          type="button"
          :aria-current="selected === null ? 'true' : undefined"
          class="focus-visible:ring-ring flex w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-start text-xs transition-colors focus-visible:ring-2 focus-visible:outline-none"
          :class="selected === null ? 'bg-primary/10 text-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'"
          @click="selected = null"
        >
          <span class="size-3.5 shrink-0" aria-hidden="true" />
          <span class="truncate">{{ t('connectors.link.tree.allRepositories') }}</span>
        </button>
      </li>

      <li v-if="level.isPending.value" class="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-xs">
        <Loader2 class="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
        {{ t('connectors.link.tree.loadingLevel') }}
      </li>
      <template v-else>
        <!-- A level read in part keeps its rows and carries upstream's text beside them. -->
        <li v-if="errorText">
          <p role="alert" class="text-destructive px-2 py-1.5 text-xs">{{ errorText }}</p>
        </li>
        <li v-for="node in rows" :key="nodeKey(parent, node.id)">
          <button
            type="button"
            :aria-expanded="drawsExpander(node) ? expanded.has(node.id) : undefined"
            :aria-current="selected?.id === node.id ? 'true' : undefined"
            :title="drawsExpander(node) ? (expanded.has(node.id) ? t('connectors.link.tree.collapse') : t('connectors.link.tree.expand')) : undefined"
            class="focus-visible:ring-ring flex w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-start text-xs transition-colors focus-visible:ring-2 focus-visible:outline-none"
            :class="selected?.id === node.id ? 'bg-primary/10 text-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'"
            :style="{ paddingInlineStart: `${8 + depth * 12}px` }"
            @click="choose(node)"
          >
            <ChevronRight v-if="drawsExpander(node)" class="size-3.5 shrink-0 transition-transform" :class="{ 'rotate-90': expanded.has(node.id) }" aria-hidden="true" />
            <span v-else class="size-3.5 shrink-0" aria-hidden="true" />
            <span class="truncate" :title="node.label">{{ node.label }}</span>
          </button>

          <ConnectionNamespaceTree
            v-if="drawsExpander(node) && expanded.has(node.id)"
            v-model:selected="selected"
            :connection-id="connectionId"
            :kind="kind"
            :parent="node.id"
            :depth="depth + 1"
          />
        </li>
        <li v-if="!rows.length" class="text-muted-foreground px-2 py-1.5 text-xs">{{ t('connectors.link.tree.empty') }}</li>
      </template>
    </ul>
  </component>
</template>

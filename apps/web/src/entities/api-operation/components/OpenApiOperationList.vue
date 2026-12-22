<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown } from 'lucide-vue-next'
import { Input } from '@knowledge/ui/input'
import type { ApiOperationInfo } from '@knowledge/contracts'
import { operationRowKey } from '../model/api-spec'
import type { ApiReferenceState } from '../model/use-api-reference'
import ApiEndpoint from './ApiEndpoint.vue'

const props = defineProps<{ state: ApiReferenceState; drawer?: boolean }>()
const emit = defineEmits<{ select: [operation: ApiOperationInfo] }>()
const { t } = useI18n()
const filters = computed(() => props.state.filters.value)
const query = computed(() => filters.value.search.trim().toLowerCase())
const selected = computed(() => props.state.selected.value)

function matches(op: ApiOperationInfo) {
  return [op.method, op.path, op.summary, ...op.tags].some(value => value?.toLowerCase().includes(query.value))
}

const groups = computed(() => {
  const all = props.state.groups.value
  if (!query.value) return all
  return all
    .map(({ tag, operations }) => ({ tag, operations: operations.filter(matches) }))
    .filter(group => group.operations.length)
})

// Each search opens its matches without changing the reader's folds or scroll position.
const list = ref<HTMLElement | null>(null)
const collapsed = computed(() => query.value ? filters.value.searchFolded : filters.value.folded)
// Reveal a deep selection on mount without scrolling the surrounding document.
watch(list, (el) => {
  const row = el?.querySelector<HTMLElement>('[aria-current]')
  if (el && row) el.scrollTop = row.offsetTop - (el.clientHeight - row.offsetHeight) / 2
}, { flush: 'post' })
watch(query, async (value, previous) => {
  if (!previous) filters.value.scrollTop = list.value?.scrollTop ?? 0
  filters.value.searchFolded.clear()
  await nextTick()
  if (list.value) list.value.scrollTop = value ? 0 : filters.value.scrollTop
})

function toggle(tag: string | null) {
  const tags = collapsed.value
  if (tags.has(tag)) tags.delete(tag)
  else tags.add(tag)
}

const hiddenSelection = computed(() => {
  const op = selected.value
  if (!op || groups.value.some(g => !collapsed.value.has(g.tag) && g.operations.includes(op))) return null
  return op
})
</script>

<template>
  <nav :ref="drawer ? undefined : state.rail" class="flex min-h-0 flex-col gap-2" :aria-label="t('apiRef.nav')">
    <p v-if="state.feedback.value" role="status" class="text-ui text-muted-foreground">{{ t(state.feedback.value) }}</p>
    <template v-else>
      <Input v-model="filters.search" type="search" :aria-label="t('apiRef.search')" :placeholder="t('apiRef.search')" class="h-11 shrink-0 xl:h-9 pointer-coarse:min-h-11" />
      <button
        v-if="hiddenSelection"
        type="button"
        aria-current="location"
        class="max-h-[25dvh] w-full shrink-0 space-y-1 overflow-y-auto rounded-md bg-primary/8 px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-2"
        @click="emit('select', hiddenSelection)"
      >
        <span class="text-ui font-medium">{{ t('apiRef.current') }}</span>
        <ApiEndpoint :method="hiddenSelection.method" :path="hiddenSelection.path" protocol="http" />
      </button>
      <div ref="list" class="relative space-y-2 overflow-y-auto overscroll-contain" :class="!drawer && 'max-h-[28rem]'">
        <p v-if="!groups.length" role="status" class="py-2 text-ui text-muted-foreground">{{ t('apiRef.noMatches') }}</p>
        <section v-for="g in groups" :key="g.tag ?? ''">
          <button
            type="button"
            class="flex min-h-11 w-full items-center gap-2 rounded-md px-1 text-left text-ui font-semibold hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 xl:pointer-fine:min-h-8"
            :aria-expanded="!collapsed.has(g.tag)"
            @click="toggle(g.tag)"
          >
            <ChevronDown class="size-4 shrink-0 text-muted-foreground" :class="collapsed.has(g.tag) && '-rotate-90'" aria-hidden="true" />
            <span class="min-w-0 [overflow-wrap:anywhere]">{{ g.tag ?? t('apiRef.untagged') }}</span>
          </button>
          <ul v-if="!collapsed.has(g.tag)" class="border-l">
            <li v-for="op in g.operations" :key="operationRowKey(op)">
              <button
                type="button"
                class="min-h-11 w-full rounded-r-md px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 xl:pointer-fine:min-h-8"
                :class="op === selected && 'bg-primary/8 ring-1 ring-primary/40 ring-inset'"
                :aria-current="op === selected ? 'location' : undefined"
                :title="op.summary ?? undefined"
                @click="emit('select', op)"
              >
                <ApiEndpoint :method="op.method" :path="op.path" protocol="http" :class="op.deprecated && 'line-through opacity-60'" />
              </button>
            </li>
          </ul>
        </section>
      </div>
    </template>
  </nav>
</template>

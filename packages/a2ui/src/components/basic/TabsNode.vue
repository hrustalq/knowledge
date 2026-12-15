<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import A2uiChildren from '../A2uiChildren'

interface TabRef {
  title: string
  child: string
}

const props = defineProps<{ tabs?: unknown }>()

const id = useId()
const active = ref(0)

const tabs = computed<TabRef[]>(() => {
  if (!Array.isArray(props.tabs)) return []
  return props.tabs.flatMap((tab): TabRef[] => {
    if (tab === null || typeof tab !== 'object') return []
    const record = tab as Record<string, unknown>
    if (typeof record.child !== 'string' || !record.child) return []
    return [{ child: record.child, title: record.title === undefined || record.title === null ? '' : String(record.title) }]
  })
})

const activeTab = computed<TabRef | undefined>(() => tabs.value[active.value] ?? tabs.value[0])
</script>

<template>
  <div class="flex flex-col gap-3">
    <div role="tablist" class="flex flex-wrap gap-1 border-b border-border">
      <button
        v-for="(tab, index) in tabs"
        :id="`${id}-tab-${index}`"
        :key="tab.child"
        type="button"
        role="tab"
        :aria-selected="index === active"
        :aria-controls="`${id}-panel`"
        :class="[
          '-mb-px border-b-2 px-3 py-1.5 text-sm transition-colors',
          index === active
            ? 'border-primary font-medium text-foreground'
            : 'border-transparent text-muted-foreground hover:text-foreground',
        ]"
        @click="active = index"
      >
        {{ tab.title }}
      </button>
    </div>
    <div :id="`${id}-panel`" role="tabpanel" :aria-labelledby="`${id}-tab-${active}`">
      <A2uiChildren v-if="activeTab" :refs="[{ id: activeTab.child }]" />
    </div>
  </div>
</template>

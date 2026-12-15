<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ url?: unknown; description?: unknown; fit?: string }>()

const FIT: Record<string, string> = {
  contain: 'object-contain',
  cover: 'object-cover',
  fill: 'object-fill',
}

const src = computed(() => (props.url === null || props.url === undefined ? '' : String(props.url)))
const alt = computed(() => (props.description === null || props.description === undefined ? '' : String(props.description)))
</script>

<template>
  <img
    v-if="src"
    :src="src"
    :alt="alt"
    loading="lazy"
    :class="['max-h-72 w-full rounded-md border border-border', FIT[props.fit ?? 'contain']]"
  >
</template>

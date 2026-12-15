<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ text?: unknown; variant?: string }>()

const content = computed(() => (props.text === null || props.text === undefined ? '' : String(props.text)))
</script>

<template>
  <p
    :class="
      variant === 'caption'
        ? 'text-caption text-muted-foreground'
        : 'text-sm leading-relaxed whitespace-pre-line text-foreground'
    "
  >
    {{ content }}
  </p>
</template>

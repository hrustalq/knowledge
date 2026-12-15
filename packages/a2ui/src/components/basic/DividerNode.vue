<script setup lang="ts">
const props = defineProps<{ axis?: string }>()
</script>

<template>
  <div
    :class="props.axis === 'vertical' ? 'h-full w-px self-stretch bg-border' : 'h-px w-full bg-border'"
    role="separator"
    :aria-orientation="props.axis === 'vertical' ? 'vertical' : 'horizontal'"
  />
</template>

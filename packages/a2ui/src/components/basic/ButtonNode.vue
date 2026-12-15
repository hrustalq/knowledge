<script setup lang="ts">
import { computed } from 'vue'
import { Button } from '@knowledge/ui/button'
import type { A2uiChildRef } from '@knowledge/a2ui/surface'
import A2uiChildren from '../A2uiChildren'

const props = defineProps<{ refs?: A2uiChildRef[]; variant?: string }>()
const emit = defineEmits<{ action: [] }>()

/** The catalog's three emphases, on the kit's variants. */
const VARIANTS: Record<string, 'default' | 'outline' | 'ghost'> = {
  primary: 'default',
  default: 'outline',
  borderless: 'ghost',
}

const variant = computed(() => VARIANTS[props.variant ?? 'default'] ?? 'outline')
</script>

<template>
  <Button type="button" size="sm" :variant="variant" @click="emit('action')">
    <A2uiChildren :refs="props.refs ?? []" />
  </Button>
</template>

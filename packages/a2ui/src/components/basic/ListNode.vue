<script setup lang="ts">
import type { A2uiChildRef } from '@knowledge/a2ui/surface'
import A2uiChildren from '../A2uiChildren'

const props = defineProps<{ refs?: A2uiChildRef[]; direction?: string; align?: string }>()

const ALIGN: Record<string, string> = {
  start: 'items-start',
  center: 'items-center',
  end: 'items-end',
  stretch: 'items-stretch',
}
</script>

<template>
  <div
    :class="[
      'flex gap-2',
      props.direction === 'horizontal' ? 'flex-row flex-wrap' : 'flex-col',
      ALIGN[props.align ?? 'stretch'],
    ]"
  >
    <A2uiChildren :refs="props.refs ?? []" />
  </div>
</template>

<script setup lang="ts">
import type { A2uiChildRef } from '@knowledge/a2ui/surface'
import A2uiChildren from '../A2uiChildren'

const props = defineProps<{ refs?: A2uiChildRef[]; justify?: string; align?: string }>()

const JUSTIFY: Record<string, string> = {
  start: 'justify-start',
  center: 'justify-center',
  end: 'justify-end',
  spaceBetween: 'justify-between',
  spaceAround: 'justify-around',
  spaceEvenly: 'justify-evenly',
}

const ALIGN: Record<string, string> = {
  start: 'items-start',
  center: 'items-center',
  end: 'items-end',
  stretch: 'items-stretch',
}
</script>

<template>
  <div :class="['flex flex-row flex-wrap gap-3', JUSTIFY[props.justify ?? 'start'], ALIGN[props.align ?? 'center']]">
    <A2uiChildren :refs="props.refs ?? []" />
  </div>
</template>

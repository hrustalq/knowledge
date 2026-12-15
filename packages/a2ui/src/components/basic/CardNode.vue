<script setup lang="ts">
import { Card, CardContent } from '@knowledge/ui/card'
import type { A2uiChildRef } from '@knowledge/a2ui/surface'
import A2uiChildren from '../A2uiChildren'

const props = defineProps<{ refs?: A2uiChildRef[] }>()
</script>

<template>
  <Card class="overflow-hidden">
    <CardContent class="p-4">
      <A2uiChildren :refs="props.refs ?? []" />
    </CardContent>
  </Card>
</template>

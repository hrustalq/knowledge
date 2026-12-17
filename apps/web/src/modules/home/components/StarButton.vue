<script setup lang="ts">
import { Star } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'

defineProps<{ title: string; starred: boolean }>()
const { t } = useI18n()
</script>

<template>
  <Button
    variant="ghost"
    size="icon-sm"
    :aria-label="t(starred ? 'home.starred.remove' : 'home.starred.add', { name: title })"
    :title="t(starred ? 'home.starred.remove' : 'home.starred.add', { name: title })"
    :class="starred ? 'text-primary' : 'text-muted-foreground hover:text-primary'"
  >
    <Star :class="starred ? 'fill-current' : ''" aria-hidden="true" />
  </Button>
</template>

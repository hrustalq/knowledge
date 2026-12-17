<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { ChevronRight } from 'lucide-vue-next'
import type { HomeAction } from '../model/actions'

defineProps<{ actions: HomeAction[] }>()
const { t } = useI18n()
</script>

<template>
  <ul class="grid min-h-full auto-rows-fr @lg:grid-cols-2">
    <li v-for="a in actions" :key="a.to">
      <RouterLink
        :to="a.to"
        class="flex h-full min-h-11 items-center gap-3 px-4 text-sm font-medium outline-none hover:bg-accent/50 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <component :is="a.icon" class="size-4 text-primary" aria-hidden="true" />
        {{ t(a.label) }}
        <ChevronRight class="ml-auto size-4 text-muted-foreground" aria-hidden="true" />
      </RouterLink>
    </li>
  </ul>
</template>

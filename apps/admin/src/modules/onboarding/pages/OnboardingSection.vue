<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { RouterLink, RouterView } from 'vue-router'

const { t } = useI18n()
const pages = [
  { path: '/onboarding', label: 'admin.draft.title' },
  { path: '/onboarding/ai', label: 'admin.ai.settings' },
]
</script>

<template>
  <nav :aria-label="t('admin.nav.onboarding')" class="mb-5 grid gap-1 border-b pb-2 text-sm sm:flex">
    <RouterLink
      v-for="page in pages" :key="page.path" :to="page.path"
      class="rounded-md px-3 py-2 hover:bg-muted focus-visible:outline-2 focus-visible:outline-primary"
      exact-active-class="bg-primary/10 font-medium text-primary"
    >{{ t(page.label) }}</RouterLink>
  </nav>
  <RouterView />
</template>

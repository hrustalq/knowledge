<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import type { HomeRecentPage } from '@knowledge/contracts'
import { RecentPageRow } from '@/entities/document'
import { usePermission } from '@/stores/permissions'
import StarButton from './StarButton.vue'

defineProps<{ pages: HomeRecentPage[]; stars: string[]; ready: boolean }>()
defineEmits<{ star: [id: string] }>()
const { t } = useI18n()
const canContribute = usePermission('workspace:contribute')
</script>

<template>
  <p v-if="pages.length === 0" class="px-4 py-4 text-sm text-muted-foreground">
    {{ t('home.recent.empty') }}
    <RouterLink v-if="canContribute" to="/create" class="text-primary underline underline-offset-2">
      {{ t('home.recent.create') }}
    </RouterLink>
  </p>
  <ul v-else class="grid divide-y @lg:grid-cols-2">
    <RecentPageRow v-for="page in pages" :key="page.documentId" :page="page" class="min-w-0 pr-2">
      <StarButton v-if="ready" :title="page.title" :starred="stars.includes(page.documentId)" @click="$emit('star', page.documentId)" />
    </RecentPageRow>
  </ul>
</template>

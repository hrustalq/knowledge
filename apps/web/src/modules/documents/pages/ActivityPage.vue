<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { PageLayout } from '@knowledge/ui/layout'
import { ActivityFeed } from '@/entities/document'

const { t } = useI18n()
</script>

<template>
  <PageLayout variant="list" :title="t('activity.title')" :subtitle="t('activity.subtitle')">
    <ActivityFeed height="calc(100vh - 16rem)" class="min-h-0 flex-1" />
  </PageLayout>
</template>

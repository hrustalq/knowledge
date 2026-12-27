<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { RequestInbox } from '@knowledge/ui/request-inbox'
import { PageLayout } from '@knowledge/ui/layout'
import { formatDateTime } from '@knowledge/contracts/format'
import { api } from '@/shared/api/queries'
import { useAuthStore } from '@/stores/auth'

const auth = useAuthStore()
const { t, locale } = useI18n()
const load = () => api.get('/v1/platform-requests')
const dismiss = (id: string) => api.post('/v1/me/request-notifications/{id}/read', { path: { id } })
const decide = (id: string, approve: boolean, reason: string) => api.post('/v1/platform-requests/{id}/decision', {
  path: { id }, body: { decision: approve ? 'approved' : 'rejected', reason },
})
</script>

<template>
  <PageLayout :title="t('admin.nav.requests')">
    <RequestInbox
      v-if="auth.me?.mode === 'session'" scope="platform" class="max-w-2xl"
      :load="load" :decide="decide" :dismiss="dismiss" :date="value => formatDateTime(value, locale)"
    />
    <p v-else>{{ t('admin.requestSession') }}</p>
  </PageLayout>
</template>

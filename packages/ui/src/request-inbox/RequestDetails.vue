<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { roles, type CurrentMembership } from './roles'

defineProps<{
  request: {
    currentMemberships?: CurrentMembership[]
    createdAt: string
    closedAt?: string | null
    expiresAt: string
    status: string
    reason: string | null
    justification: string | null
  }
  workspace?: boolean
  date: (value: string) => string
}>()
const { t } = useI18n()
</script>

<template>
  <p>{{ t(workspace ? 'ui.requests.workspace' : 'ui.requests.platform') }}</p>
  <template v-if="request.currentMemberships">
    <p v-if="!request.currentMemberships.length">{{ t('ui.requests.noMemberships') }}</p>
    <p v-for="member in request.currentMemberships" :key="member.workspaceId" class="font-medium">
      {{ t('ui.requests.current', { workspace: member.name, role: t(roles[member.role]) }) }}
    </p>
  </template>
  <p v-if="request.createdAt" class="text-xs text-muted-foreground">{{ t('ui.requests.opened', { date: date(request.createdAt) }) }}</p>
  <p v-if="request.justification" class="whitespace-pre-wrap">{{ t('ui.requests.justification', { text: request.justification }) }}</p>
  <p v-if="request.status === 'pending' && request.expiresAt" class="text-xs text-muted-foreground">{{ t('ui.requests.expires', { date: date(request.expiresAt) }) }}</p>
  <p v-else-if="request.closedAt || request.status === 'expired'" class="text-xs text-muted-foreground">{{ t('ui.requests.closed', { date: date(request.closedAt ?? request.expiresAt) }) }}</p>
  <p v-if="request.reason" class="whitespace-pre-wrap">{{ t('ui.requests.reason', { text: request.reason }) }}</p>
</template>

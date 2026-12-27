<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { TriangleAlert } from 'lucide-vue-next'
import type { AdminAccessPolicyResponse } from '@knowledge/contracts'

defineProps<{
  snapshot: AdminAccessPolicyResponse
  policy: AdminAccessPolicyResponse['policy']
  creationOnly?: boolean
}>()
const { t } = useI18n()
</script>

<template>
  <div class="bg-muted/50 space-y-2 rounded-md p-3 text-sm [overflow-wrap:anywhere]">
    <h3 class="font-medium">{{ t('admin.access.preview') }}</h3>
    <template v-if="!creationOnly">
      <p v-if="snapshot.passwordLogin || policy.registration !== 'open'">{{ t(policy.registration === 'open' ? 'admin.access.direct' : 'admin.access.closed') }}</p>
      <p v-if="!snapshot.passwordLogin">{{ t('admin.access.ceiling') }}</p>
      <p>{{ t(policy.requireVerifiedEmail ? 'admin.access.verified' : 'admin.access.unverified') }}</p>
      <p v-if="!policy.defaultMembership">{{ t('admin.access.none') }}</p>
      <template v-else>
        <p>
          {{ t('admin.access.grant', {
            role: t(`admin.access.${policy.defaultMembership.role}`),
            workspace: snapshot.workspaceName ?? policy.defaultMembership.workspaceId,
          }) }}
        </p>
        <code v-if="snapshot.workspaceName" class="text-muted-foreground block text-xs">{{ policy.defaultMembership.workspaceId }}</code>
        <p v-if="!snapshot.workspaceName">{{ t('admin.access.missing') }}</p>
        <p v-else-if="policy.registration !== 'open'">{{ t('admin.access.inactive') }}</p>
        <p v-else>{{ t(policy.requireVerifiedEmail ? 'admin.access.after' : 'admin.access.immediate') }}</p>
        <p v-if="policy.defaultMembership.role === 'admin'" class="text-destructive flex items-start gap-2 font-medium">
          <TriangleAlert class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          {{ t('admin.access.warning') }}
        </p>
      </template>
      <p class="text-muted-foreground">{{ t('admin.access.managed') }}</p>
    </template>
    <p>{{ t(policy.workspaceCreation === 'self-service' ? 'admin.access.self' : 'admin.access.restricted') }}</p>
  </div>
</template>

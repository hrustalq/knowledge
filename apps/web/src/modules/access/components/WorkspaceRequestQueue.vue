<script setup lang="ts">
import { ref } from 'vue'
import { RequestInbox } from '@knowledge/ui/request-inbox'
import { api, isApiRequestError } from '@/shared/api/queries'
import { formatDateTime } from '@/shared/utils/format'

const props = defineProps<{ workspaceId: string }>()
const hidden = ref(false)

async function load() {
  try {
    return await api.get('/v1/workspaces/{id}/requests', { path: { id: props.workspaceId } })
  } catch (error) {
    // Implicit platform access never makes somebody a local reviewer.
    if (isApiRequestError(error) && error.status === 404) hidden.value = true
    throw error
  }
}
const dismiss = (id: string) => api.post('/v1/me/request-notifications/{id}/read', { path: { id } })
const decide = (requestId: string, approve: boolean, reason: string) => api.post('/v1/workspaces/{id}/requests/{requestId}/decision', {
  path: { id: props.workspaceId, requestId }, body: { decision: approve ? 'approve' : 'reject', reason: reason || undefined },
})
</script>

<template>
  <RequestInbox
    v-if="!hidden" scope="workspace" class="max-w-2xl border-b pb-4"
    :load="load" :date="formatDateTime" :dismiss="dismiss" :decide="decide"
  />
</template>

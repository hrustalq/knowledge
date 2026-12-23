<script setup lang="ts">
import { onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { Button } from '@knowledge/ui/button'
import { getWorkspaceId } from '@/shared/api/api'
import { api, apiQueryOptions } from '@/shared/api/queries'
import { accessLost, privateRead } from '../lib/skill-management'

const emit = defineEmits<{ changed: []; unavailable: [] }>()
const { t } = useI18n()
const workspaceId = getWorkspaceId()
const open = ref(false)
const busy = ref(false)
const changed = ref(false)
const controller = new AbortController()
onUnmounted(() => controller.abort())
const policy = useQuery({
  ...apiQueryOptions('/v1/skills/scripts/policy', { query: { workspaceId } }),
  ...privateRead, enabled: open,
})
const state = policy.data
async function apply() {
  const current = state.value
  if (!current || busy.value || policy.isFetching.value) return
  busy.value = true
  const { signal } = controller
  try {
    await api.put('/v1/skills/scripts/policy', {
      signal, body: { workspaceId, enabled: !current.workspaceEnabled, expectedRevision: current.revision },
    })
    if (!signal.aborted) emit('changed')
  } catch (error) {
    if (signal.aborted) return
    if (accessLost(error)) return emit('unavailable')
    changed.value = true
    await policy.refetch()
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="space-y-2 text-ui">
    <button type="button" class="min-h-9 rounded-sm font-medium text-primary hover:underline focus-visible:ring-3 focus-visible:ring-ring"
      :aria-expanded="open" @click="open = !open">{{ t('scriptAccess.policy') }}</button>
    <div v-if="open" class="space-y-2 border-l pl-4">
      <p v-if="changed" role="alert">{{ t('scriptAccess.changed') }}</p>
      <p v-if="policy.isFetching.value" role="status">{{ t('common.loading') }}</p>
      <div v-else-if="policy.isError.value" role="alert">
        {{ t('skillLibrary.failed') }}
        <Button variant="outline" @click="policy.refetch()">{{ t('common.retry') }}</Button>
      </div>
      <template v-else-if="state">
        <p>{{ t(state.operatorEnabled ? 'scriptAccess.operatorOn' : 'scriptAccess.operatorOff') }}</p>
        <p>{{ t(state.workspaceEnabled ? 'scriptAccess.workspaceOn' : 'scriptAccess.workspaceOff') }}</p>
        <p v-if="state.workspaceEnabled">{{ t('scriptAccess.clearAll') }}</p>
        <Button v-if="state.workspaceEnabled || state.operatorEnabled" variant="outline" :disabled="busy" @click="apply">
          {{ t(state.workspaceEnabled ? 'scriptAccess.disablePolicy' : 'scriptAccess.enablePolicy') }}
        </Button>
      </template>
    </div>
  </div>
</template>

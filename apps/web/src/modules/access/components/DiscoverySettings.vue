<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { WORKSPACE_DISCOVERY_MODES, type WorkspaceDiscoveryMode } from '@knowledge/contracts/identity'
import { Button } from '@knowledge/ui/button'
import { api, isApiRequestError } from '@/shared/api/queries'

const props = defineProps<{ workspaceId: string }>()
const { t } = useI18n()
const current = ref<WorkspaceDiscoveryMode>()
const mode = ref<WorkspaceDiscoveryMode>()
const hidden = ref(false)
const busy = ref(true)
const error = ref('')
const saved = ref(false)

async function sync(save = false) {
  if (save && (busy.value || !mode.value || mode.value === current.value)) return
  busy.value = true
  error.value = ''
  saved.value = false
  const path = { id: props.workspaceId }
  try {
    const settings = save && mode.value
      ? await api.put('/v1/workspaces/{id}/discovery', { path, body: { mode: mode.value } })
      : await api.get('/v1/workspaces/{id}/discovery', { path })
    current.value = settings.mode
    mode.value = settings.mode
    saved.value = save
  } catch (e) {
    // An implicit platform admin may manage other settings without local authority.
    if (!save && isApiRequestError(e) && e.status === 404) hidden.value = true
    else {
      if (isApiRequestError(e) && [403, 404].includes(e.status)) current.value = undefined
      error.value = t(save ? 'discovery.saveFailed' : 'discovery.loadFailed')
    }
  } finally {
    busy.value = false
  }
}
onMounted(() => sync())
</script>

<template>
  <form v-if="!hidden" class="space-y-3 border-t pt-6 text-sm" @submit.prevent="sync(true)">
    <fieldset :disabled="busy">
      <legend class="font-medium">{{ t('discovery.settings') }}</legend>
      <p class="mt-1 max-w-prose text-xs text-muted-foreground">{{ t('discovery.hint') }}</p>
      <div v-if="current" class="mt-2">
        <label v-for="option in WORKSPACE_DISCOVERY_MODES" :key="option" class="flex min-h-10 items-center gap-2">
          <input v-model="mode" type="radio" name="discovery" :value="option" class="size-4 shrink-0 accent-primary focus-visible:ring-2 focus-visible:ring-ring" />
          {{ t(`discovery.modes.${option}`) }}
        </label>
        <p v-if="mode === 'domain'" class="mt-2 max-w-prose text-xs text-muted-foreground">{{ t('discovery.domainHint') }}</p>
      </div>
    </fieldset>
    <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
    <p v-if="saved && mode === current" role="status">{{ t('discovery.saved') }}</p>
    <Button v-if="current" type="submit" variant="outline" :disabled="busy || mode === current">
      {{ t(busy ? 'common.saving' : 'common.save') }}
    </Button>
    <p v-else-if="busy" role="status">{{ t('common.loading') }}</p>
    <Button v-else type="button" variant="outline" @click="sync()">{{ t('common.retry') }}</Button>
  </form>
</template>

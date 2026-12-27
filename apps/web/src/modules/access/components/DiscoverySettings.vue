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

function lostAccess(e: unknown) {
  return isApiRequestError(e) && [403, 404].includes(e.status)
}

// The selected radio can change before a manual reload. Compare with the
// actual write, never with the new selection.
const unconfirmed = new Set<WorkspaceDiscoveryMode>()

async function load() {
  // A lost PUT response can leave discovery enabled. Until a read succeeds,
  // the previous setting is no longer a safe reason to disable Save.
  current.value = undefined
  busy.value = true
  error.value = ''
  saved.value = false
  try {
    const settings = await api.get('/v1/workspaces/{id}/discovery', { path: { id: props.workspaceId } })
    // Restore the controls after temporary loss of access. A read can
    // overtake any lost PUT. With conflicting writes only Save confirms.
    mode.value ??= settings.mode
    if (unconfirmed.size > 1 || (unconfirmed.size === 1 && !unconfirmed.has(settings.mode))) {
      error.value = t('discovery.unconfirmed')
      return
    }
    current.value = settings.mode
    saved.value = unconfirmed.size > 0
    unconfirmed.clear()
  } catch (e) {
    // An implicit platform admin may manage other settings without local authority.
    if (!mode.value && !unconfirmed.size && isApiRequestError(e) && e.status === 404) hidden.value = true
    if (lostAccess(e)) mode.value = undefined
    error.value = t(mode.value ? 'discovery.unconfirmed' : 'discovery.loadFailed')
  } finally {
    busy.value = false
  }
}

async function save() {
  if (busy.value || !mode.value || mode.value === current.value) return
  busy.value = true
  error.value = ''
  saved.value = false
  try {
    const settings = await api.put('/v1/workspaces/{id}/discovery', {
      path: { id: props.workspaceId }, body: { mode: mode.value },
    })
    unconfirmed.clear()
    current.value = settings.mode
    mode.value = settings.mode
    saved.value = true
  } catch (e) {
    if (lostAccess(e)) {
      current.value = undefined
      mode.value = undefined
      error.value = t('discovery.saveFailed')
    } else {
      unconfirmed.add(mode.value)
      await load()
    }
  } finally {
    busy.value = false
  }
}
onMounted(() => load())
</script>

<template>
  <form v-if="!hidden" class="space-y-3 border-t pt-6 text-sm" @submit.prevent="save">
    <fieldset :disabled="busy">
      <legend class="font-medium">{{ t('discovery.settings') }}</legend>
      <p class="mt-1 max-w-prose text-xs text-muted-foreground">{{ t('discovery.hint') }}</p>
      <div v-if="mode" class="mt-2">
        <label v-for="option in WORKSPACE_DISCOVERY_MODES" :key="option" class="flex min-h-10 items-center gap-2">
          <input v-model="mode" type="radio" name="discovery" :value="option" class="size-4 shrink-0 accent-primary focus-visible:ring-2 focus-visible:ring-ring" />
          {{ t(`discovery.modes.${option}`) }}
        </label>
        <p v-if="mode === 'domain'" class="mt-2 max-w-prose text-xs text-muted-foreground">{{ t('discovery.domainHint') }}</p>
      </div>
    </fieldset>
    <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
    <p v-if="saved && mode === current" role="status">{{ t('discovery.saved') }}</p>
    <p v-if="busy && !current" role="status">{{ t('common.loading') }}</p>
    <div v-else-if="mode" class="flex flex-wrap gap-2">
      <Button type="submit" variant="outline" :disabled="busy || mode === current">
        {{ t(busy ? 'common.saving' : 'common.save') }}
      </Button>
      <Button v-if="!current" type="button" variant="ghost" @click="load()">{{ t('discovery.reload') }}</Button>
    </div>
    <Button v-else type="button" variant="outline" @click="load()">{{ t('common.retry') }}</Button>
  </form>
</template>

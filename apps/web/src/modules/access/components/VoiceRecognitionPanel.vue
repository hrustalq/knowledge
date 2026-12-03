<script setup lang="ts">
/**
 * Voice recognition for the workspace (#1403, docs/features/89 § Consent): the
 * admin's switch and how many members hold an active consent. The count is the
 * whole answer — no person, no vector, no link to a profile — because the API
 * has no such field to render.
 *
 * The switch saves **on change**, not with the page's Save: it is a different
 * write with a different effect, and riding the purpose/features form would let
 * one click rewrite the other. The answer is adopted into the query cache, so
 * the box shows what the server stored rather than what was clicked.
 *
 * With the deployment's ceiling off the box stays disabled and the notice names
 * the env key: the server is the cause, never "off by your choice". The stored
 * value is still shown, so turning the ceiling on later restores the admin's
 * choice instead of resetting it.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import type { VoiceSettingsResponse } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { getWorkspaceId } from '@/shared/api/api'
import { Button } from '@knowledge/ui/button'
import { Checkbox } from '@knowledge/ui/checkbox'
import { voiceEnabled } from '../model/voice'
import { saveVoiceSettings } from '../model/voice-api'

const { t } = useI18n()
const queryClient = useQueryClient()
const workspaceId = getWorkspaceId()

const options = apiQueryOptions('/v1/workspaces/{id}/voice-settings', { path: { id: workspaceId } })
const query = useQuery(options)
const settings = computed(() => query.data.value as VoiceSettingsResponse | undefined)

const loadFailed = computed(() => query.isError.value)
const stored = computed(() => settings.value?.voiceProfiles === 'allow')
const ceilingOff = computed(() => settings.value?.ceilingEnabled === false)
const saving = ref(false)

async function toggle(next: boolean) {
  if (!settings.value || saving.value) return
  saving.value = true
  try {
    const answer = await saveVoiceSettings(workspaceId, next ? 'allow' : null)
    // Adopt the server's answer: `enabled` is its composition of the ceiling and the stored policy.
    queryClient.setQueryData(options.queryKey, answer)
    toast.success(t('features.voice.saved'))
  } catch (e) {
    toast.error(t('features.voice.failed', { error: errorMessage(e, t) }))
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section aria-labelledby="voice-heading" class="space-y-3">
    <div>
      <h2 id="voice-heading" class="text-base font-semibold">{{ t('features.voice.title') }}</h2>
      <p v-if="settings && voiceEnabled(settings)" class="kn-measure mt-0.5 text-sm text-muted-foreground">
        {{ t('features.voice.hint') }}
      </p>
    </div>

    <p v-if="loadFailed" class="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
      {{ t('features.voice.loadFailed') }}
      <Button size="sm" variant="outline" :disabled="query.isFetching.value" @click="query.refetch()">
        {{ t('common.retry') }}
      </Button>
    </p>

    <template v-else-if="settings">
      <label class="flex items-start gap-3">
        <Checkbox
          :model-value="stored"
          :disabled="saving || ceilingOff"
          class="mt-0.5"
          @update:model-value="(v) => toggle(v === true)"
        />
        <span>
          <span class="block text-sm font-medium">{{ t('features.voice.toggle') }}</span>
          <span class="kn-measure block text-xs text-muted-foreground">
            {{ t('features.voice.count', { count: settings.enrolledCount }, settings.enrolledCount) }}
          </span>
        </span>
      </label>
      <p v-if="ceilingOff" class="kn-measure text-xs text-muted-foreground">
        {{ t('features.voice.ceilingOff', { env: 'VOICE_PROFILES_ENABLED' }) }}
      </p>
    </template>
  </section>
</template>

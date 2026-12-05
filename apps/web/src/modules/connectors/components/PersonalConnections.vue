<script setup lang="ts">
/**
 * The person's own recording grants on the Connections tab (#1595, #1494,
 * docs/features/88 § Ingestion): Zoom and Slack, above the workspace accounts
 * the connectors dial through.
 *
 * **Personal, not admin-gated.** Each row reads the caller's own grant, so every
 * member sees the group — the workspace list's `canManage` prop never reaches
 * here.
 *
 * **Only while notes are on.** Every `/v1/zoom` and `/v1/slack` route answers
 * the bare 404 for a person whose notes switch is off, so both reads are
 * `enabled` on that flag and the group is gated on it as well: a disabled query
 * keeps its last `isSuccess`, and a "not configured" hint drawn over cached
 * answers would blame the deployment for the person's own choice.
 *
 * A deployment with neither app configured shows the one-line hint instead of an
 * empty group, and no heading over it.
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { useAuthStore } from '@/stores/auth'
import ProviderCard from './ProviderCard.vue'
import { providerAdapter, providerQuery, type ProviderAdapter, type ProviderSnapshot } from '../model/notes-providers'

const { t } = useI18n()
const auth = useAuthStore()
const queryClient = useQueryClient()

const on = computed(() => auth.me?.notesEnabled === true)

/** The two rows; each reads its own status route, and only while notes are on. */
const zoom = providerAdapter('zoom')
const slack = providerAdapter('slack')
const zoomStatus = useQuery(computed(() => ({ ...providerQuery(zoom), enabled: on.value })))
const slackStatus = useQuery(computed(() => ({ ...providerQuery(slack), enabled: on.value })))
/** A deployment with neither app configured shows the one-line hint instead of an empty group. */
const off = computed(() => zoomStatus.data.value?.available !== true && slackStatus.data.value?.available !== true)
const answered = computed(() => zoomStatus.isSuccess.value && slackStatus.isSuccess.value)

/**
 * A fresh read for a row's focus return: the same route, written into the same
 * cache entry the section's query holds, so a reconnect cannot be followed by a
 * row that still says "not connected".
 */
async function reload(provider: ProviderAdapter): Promise<ProviderSnapshot> {
  const answer = await provider.status()
  queryClient.setQueryData(providerQuery(provider).queryKey, answer)
  return answer
}
</script>

<template>
  <section v-if="on && !off" aria-labelledby="personal-connections" class="space-y-3">
    <h2 id="personal-connections" class="text-sm font-medium">{{ t('connectors.connections.personal') }}</h2>
    <ProviderCard
      v-if="zoomStatus.data.value?.available"
      :provider="zoom"
      :status="zoomStatus.data.value"
      :reload="() => reload(zoom)"
    />
    <ProviderCard
      v-if="slackStatus.data.value?.available"
      :provider="slack"
      :status="slackStatus.data.value"
      :reload="() => reload(slack)"
    />
  </section>
  <p v-else-if="on && answered" class="text-muted-foreground text-xs">{{ t('notes.providers.notConfigured') }}</p>
</template>

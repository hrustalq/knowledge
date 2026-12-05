<script setup lang="ts">
/**
 * /settings/notes (#1452, #1494, docs/features/88 § Ingestion): the recording
 * apps — Zoom and Slack — that bring a person's calls into notes.
 *
 * The person's own notes switch moved to /settings/features (#1594), next to the
 * workspace sections, and this page reads it only to decide whether the cards
 * can render at all: with notes off every notes route 404s, so a read here would
 * be a console full of refusals for a card that cannot work.
 *
 * A deployment with neither app configured shows the one-line hint instead of an
 * empty section — never the same sentence for notes switched off, which would
 * blame the deployment for the person's own choice.
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { useAuthStore } from '@/stores/auth'
import { PageHeader } from '@knowledge/ui/layout'
import ProviderCard from '../components/ProviderCard.vue'
import { providerAdapter, providerQuery, type ProviderAdapter, type ProviderSnapshot } from '../model/providers'

const { t } = useI18n()
const auth = useAuthStore()
const queryClient = useQueryClient()

const on = computed(() => auth.me?.notesEnabled === true)

/**
 * The two provider rows (#1494). Each reads its own status route, and only while
 * notes are on, so a switch-off deployment does not collect refusals for cards
 * it cannot draw.
 */
const zoom = providerAdapter('zoom')
const slack = providerAdapter('slack')
const zoomStatus = useQuery(computed(() => ({ ...providerQuery(zoom), enabled: on.value })))
const slackStatus = useQuery(computed(() => ({ ...providerQuery(slack), enabled: on.value })))
/** A deployment with neither app configured shows the one-line hint instead of an empty section. */
const off = computed(() => zoomStatus.data.value?.available !== true && slackStatus.data.value?.available !== true)
const answered = computed(() => zoomStatus.isSuccess.value && slackStatus.isSuccess.value)

/**
 * A fresh read for a card's focus return: the same route, written into the same
 * cache entry the page's query holds, so a reconnect cannot be followed by a page
 * that still says "not connected".
 */
async function reload(provider: ProviderAdapter): Promise<ProviderSnapshot> {
  const answer = await provider.status()
  queryClient.setQueryData(providerQuery(provider).queryKey, answer)
  return answer
}
</script>

<template>
  <div class="flex w-full min-w-0 flex-col gap-6">
    <PageHeader :title="t('notes.switch')" :subtitle="t('notes.settingsSubtitle')" />

    <!-- One row per provider the deployment can connect. The card is the only
         user of the two grants' routes: it reads, connects, tests and deletes,
         and a deployment with no app shows the one-line hint below instead. -->
    <section v-if="on && !off" aria-labelledby="notes-providers" class="space-y-3">
      <h2 id="notes-providers" class="text-sm font-medium">{{ t('notes.providers.title') }}</h2>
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
  </div>
</template>

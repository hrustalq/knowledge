<script setup lang="ts">
/**
 * /settings/notes (#1452, docs/features/88 § The second opt-in is the person's):
 * the person's own notes switch — the product switch, distinct from the server's
 * `NOTES_ENABLED` ceiling.
 *
 * The page shows the **effective** availability, `me.notesEnabled` (the AND of
 * the two), because that is what every notes route answers to. Saving stores the
 * person's row and re-reads `/me`; a stored `true` that leaves `/me` still false
 * means the ceiling is off, and the page then says the server does not offer
 * notes — never a toast blaming the person for a switch they just turned on.
 *
 * The memory settings page's shape: a header, one labelled checkbox and a hint,
 * and a `PageState` for the state the person cannot change.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { NotebookPen, ServerOff } from 'lucide-vue-next'
import { api } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { useAuthStore } from '@/stores/auth'
import { Checkbox } from '@knowledge/ui/checkbox'
import { PageHeader, PageState } from '@knowledge/ui/layout'
import ProviderCard from '../components/ProviderCard.vue'
import { providerAdapter, providerQuery, type ProviderAdapter, type ProviderSnapshot } from '../model/providers'

const { t } = useI18n()
const auth = useAuthStore()
const queryClient = useQueryClient()

const on = computed(() => auth.me?.notesEnabled === true)
const saving = ref(false)
/**
 * The ceiling, learned the only way the client can: a save that stored `true`
 * while the effective value stayed false. Cleared by a save that takes effect.
 */
const ceiling = ref(false)

/**
 * The two provider rows (#1494). Each reads its own status route, and only while
 * notes are on: with the switch off every notes route 404s, so a read here would
 * be a console full of refusals for a card that cannot render anyway.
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

async function toggle(next: boolean) {
  if (saving.value) return
  saving.value = true
  try {
    const answer = await api.patch('/v1/me/notes', { body: { enabled: next } })
    await auth.reload()
    ceiling.value = answer.enabled && auth.me?.notesEnabled !== true
    if (!ceiling.value) toast.success(next ? t('notes.switchedOn') : t('notes.switchedOff'))
  } catch (error) {
    toast.error(errorMessage(error, t))
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="flex w-full min-w-0 flex-col gap-6">
    <PageHeader :title="t('notes.switch')" :subtitle="t('notes.settingsSubtitle')" />

    <!-- The ceiling is off: the person's row was stored, and the server still
         refuses every notes route. Nothing they can do here changes that. -->
    <PageState
      v-if="ceiling"
      state="empty"
      :icon="ServerOff"
      :title="t('notes.serverOffTitle')"
      :description="t('notes.serverOff')"
    />

    <section aria-labelledby="notes-switch" class="space-y-1.5">
      <h2 id="notes-switch" class="sr-only">{{ t('notes.switch') }}</h2>
      <label class="flex items-start gap-3">
        <Checkbox
          :model-value="on"
          :disabled="saving"
          class="mt-0.5"
          @update:model-value="(value) => void toggle(value === true)"
        />
        <span>
          <span class="block text-sm font-medium">{{ t('notes.switch') }}</span>
          <span class="text-muted-foreground kn-measure block text-xs">{{ t('notes.switchHint') }}</span>
        </span>
      </label>
      <p class="text-muted-foreground flex items-center gap-1.5 text-xs">
        <NotebookPen class="size-3.5" aria-hidden="true" />
        {{ t('notes.switchWhere') }}
      </p>
    </section>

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

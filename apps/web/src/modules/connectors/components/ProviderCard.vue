<script setup lang="ts">
/**
 * One personal connection row on the Connections tab (#1494, #1595,
 * docs/features/88 § Ingestion): its name, whether this person's grant is
 * there, and the three things they can do about it — connect (or reconnect),
 * test, disconnect.
 *
 * **One component, two rows.** Everything drawn here comes from props and `t()`,
 * so the Slack row is the same markup as the Zoom row and a third provider
 * would be a third call to the model, not a second card. It imports nothing
 * from another feature module: `openOauthTab` is the connector entity's,
 * `confirm` is the UI kit's, and the state machine is this module's own model.
 *
 * **No secret is rendered.** No token, no ciphertext, no account id and no
 * authorize URL is kept: the URL is fetched inside the click and handed straight
 * to the tab, so it never reaches this component's state or the DOM.
 *
 * `openOauthTab` registers the `focus` listener itself and calls `onReturn`
 * once, so the row re-reads its status on the return without a second listener
 * — and the tab opens before the URL resolves, so a popup blocker cannot stop
 * it. The rows stack below `sm`; the buttons carry `kn-hit`, which grows the
 * target to 44 px on a coarse pointer.
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { CircleCheck, Loader2 } from 'lucide-vue-next'
import { confirm } from '@knowledge/ui/confirm'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { errorMessage } from '@/shared/api/errors'
import { openOauthTab } from '@/entities/connector'
import {
  applyCheck,
  applyDisconnect,
  applyStatus,
  beginConnect,
  beginTest,
  connectFailed,
  disconnectFailed,
  stepFromStatus,
  type ProviderAdapter,
  type ProviderSnapshot,
  type ProviderStep,
} from '../model/notes-providers'

const props = defineProps<{
  provider: ProviderAdapter
  /** The page's read, shared with `reload` through the query cache; undefined until it answers. */
  status: ProviderSnapshot | undefined
  /** A fresh read of the status route — what the focus return after the tab calls. */
  reload: () => Promise<ProviderSnapshot>
}>()

const { t } = useI18n()

const step = ref<ProviderStep>(stepFromStatus(props.status))
// The page's read can answer after the first render (SSR hands the shell over
// before the client's own read lands), and a row that ignored it would say
// "not connected" about a connected account.
watch(
  () => props.status,
  (next) => {
    step.value = applyStatus(step.value, next)
  },
)

const name = computed(() => t(props.provider.label))
const busy = computed(() => step.value.state === 'connecting' || step.value.state === 'testing')
const testing = computed(() => step.value.state === 'testing')
const granted = computed(() => step.value.granted)

async function connect(): Promise<void> {
  if (busy.value) return
  step.value = beginConnect(step.value)
  try {
    await openOauthTab(
      async () => {
        const url = await props.provider.authorize()
        // The row only renders when the deployment has the app, so a null here
        // is a configuration that changed under the page: refused, not opened.
        if (!url) throw new Error(t('notes.providers.notOffered', { provider: name.value }))
        return url
      },
      async () => {
        try {
          step.value = applyStatus(step.value, await props.reload())
        } catch (error) {
          step.value = connectFailed(t('notes.providers.failed', { error: errorMessage(error, t) }))
        }
      },
    )
  } catch (error) {
    step.value = connectFailed(t('notes.providers.failed', { error: errorMessage(error, t) }))
  }
}

async function test(): Promise<void> {
  if (busy.value) return
  step.value = beginTest(step.value)
  try {
    step.value = applyCheck(step.value, await props.provider.check())
  } catch (error) {
    // The call itself failed, which says nothing about the grant: the row keeps
    // it and the line names what could not be done.
    step.value = applyCheck(step.value, {
      ok: false,
      accountLabel: null,
      message: t('notes.providers.testFailed', { error: errorMessage(error, t) }),
    })
  }
}

async function disconnect(): Promise<void> {
  if (busy.value) return
  const yes = await confirm({
    title: t('notes.providers.disconnectTitle', { provider: name.value }),
    description: t('notes.providers.disconnectBody'),
    action: t('notes.providers.confirm'),
    cancel: t('notes.providers.cancel'),
    destructive: true,
  })
  if (!yes) return
  try {
    await props.provider.disconnect()
    step.value = applyDisconnect()
  } catch (error) {
    step.value = disconnectFailed(step.value, t('notes.providers.disconnectFailed', { error: errorMessage(error, t) }))
  }
}
</script>

<template>
  <div
    class="flex flex-col gap-3 rounded-lg border px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
    :data-provider="provider.id"
  >
    <div class="min-w-0 space-y-1" data-provider-name>
      <p class="flex flex-wrap items-center gap-2 text-sm font-medium">
        <span class="truncate">{{ name }}</span>
        <Badge :variant="granted ? 'secondary' : 'outline'" data-provider-pill>
          <CircleCheck v-if="granted" class="shrink-0" aria-hidden="true" />
          {{ granted ? t('notes.providers.connected') : t('notes.providers.disconnected') }}
        </Badge>
      </p>

      <!-- The account is the provider's own name for it; an id or a token never renders. -->
      <p v-if="step.accountLabel" class="text-muted-foreground truncate text-xs">{{ step.accountLabel }}</p>
      <p v-else-if="testing" class="text-muted-foreground flex items-center gap-1.5 text-xs">
        <Loader2 class="size-3 shrink-0 animate-spin" aria-hidden="true" />
        {{ t('notes.providers.testingHint', { provider: name }) }}
      </p>

      <!-- The one line the card adds when something went wrong. -->
      <p v-if="step.message" class="text-destructive text-xs" role="alert">{{ step.message }}</p>
    </div>

    <div class="flex flex-wrap gap-2" data-provider-actions>
      <Button variant="outline" size="sm" :disabled="busy" @click="connect">
        <Loader2 v-if="step.state === 'connecting'" class="size-3.5 animate-spin" aria-hidden="true" />
        {{ granted ? t('notes.providers.reconnect', { provider: name }) : t('notes.providers.connect', { provider: name }) }}
      </Button>
      <Button variant="outline" size="sm" :disabled="busy || !granted" @click="test">
        <Loader2 v-if="testing" class="size-3.5 animate-spin" aria-hidden="true" />
        {{ testing ? t('notes.providers.testing') : t('notes.providers.test') }}
      </Button>
      <Button variant="ghost" size="sm" :disabled="busy || !granted" @click="disconnect">
        {{ t('notes.providers.disconnect') }}
      </Button>
    </div>
  </div>
</template>

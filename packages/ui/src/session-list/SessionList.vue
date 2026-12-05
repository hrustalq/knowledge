<script setup lang="ts">
/**
 * Rows of login sessions (#75, #292): how each was opened, from where, and when
 * it was last used. Shared by your own profile, a workspace's member view and
 * the admin console's user page (#1239), so every surface reads a session the
 * same way; the caller owns the fetching and decides what revoking means. The
 * current session gets no button: signing out the page you are reading is what
 * Log out is for.
 *
 * Past ten sessions (#1601) the list grows a search field above the rows,
 * matching the device, sign-in method, provider and IP each row already shows.
 * The field is an overflow affordance, not a count: a caller's heading keeps
 * the total, a query that matches nothing says so and offers Clear, and a list
 * that shrinks back to the threshold drops the field and its query with it.
 */
import { computed, ref, useId } from 'vue'
import { useI18n } from 'vue-i18n'
import { Monitor } from 'lucide-vue-next'
import { Button } from '../button'
import { Input } from '../input'
import type { SessionRow } from './types'
import { describeUserAgent } from './user-agent'
import {
  filterSessions,
  needsSessionSearch,
  type SessionLabelResolver,
} from './session-filter'

const props = defineProps<{
  sessions: SessionRow[]
  revoke: (id: string) => Promise<void>
  /** "5 minutes ago" for an ISO time, in the app's locale: the kit formats no dates itself. */
  when: (iso: string) => string
  /** Sessions the list must hold before the field appears; a caller that never wants it raises this. */
  searchThreshold?: number
}>()

const { t } = useI18n()
const pending = ref<string | null>(null)
const query = ref('')
const searchId = useId()

const METHOD: Record<string, string> = {
  password: 'ui.sessions.method.password',
  oidc: 'ui.sessions.method.oidc',
  saml: 'ui.sessions.method.saml',
  ldap: 'ui.sessions.method.ldap',
}

function device(s: SessionRow): string {
  const d = describeUserAgent(s.userAgent)
  if (!d) return t('ui.sessions.unknownDevice')
  return d.os ? t('ui.sessions.onDevice', { browser: d.browser, os: d.os }) : d.browser
}

/** The words a row renders, in the reader's language — the filter matches only these. */
const labels: SessionLabelResolver = {
  device,
  method: (s) => t(METHOD[s.authMethod] ?? METHOD.password),
}

const showSearch = computed(() => needsSessionSearch(props.sessions.length, props.searchThreshold))
const visible = computed(() => {
  // A list that shrank to the threshold hides the field; the query it held must
  // stop narrowing then, or the card shows a blank list with no way back.
  const needle = showSearch.value ? query.value.trim() : ''
  return needle ? filterSessions(props.sessions, needle, labels) : props.sessions
})
const noMatches = computed(() => showSearch.value && query.value.trim() !== '' && !visible.value.length)

/** Back to every row; the field stays in place for the next query. */
function clear() {
  query.value = ''
}

async function onRevoke(id: string) {
  pending.value = id
  try {
    // Revoking keeps the filter: the pending row leaves on the caller's refresh
    // and the rest of the matches stay visible.
    await props.revoke(id)
  } finally {
    pending.value = null
  }
}
</script>

<template>
  <div class="min-w-0">
    <div v-if="showSearch" class="mb-3 flex flex-wrap items-center gap-2">
      <label :for="searchId" class="text-xs font-medium">{{ t('ui.sessions.searchLabel') }}</label>
      <Input
        :id="searchId"
        v-model="query"
        type="search"
        class="w-full sm:w-72"
        :placeholder="t('ui.sessions.search')"
        @keydown.esc="clear"
      />
    </div>
    <p
      v-if="noMatches"
      role="status"
      class="rounded-lg border border-dashed px-3 py-6 text-center text-xs text-muted-foreground"
    >
      {{ t('ui.sessions.noMatch') }}
      <button
        type="button"
        class="ml-1 rounded-sm text-primary underline underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring"
        @click="clear"
      >
        {{ t('ui.sessions.clearSearch') }}
      </button>
    </p>
    <ul v-else class="space-y-3">
      <li v-for="s in visible" :key="s.id" class="flex items-start gap-2.5 text-sm">
        <Monitor class="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div class="min-w-0 flex-1">
          <p class="truncate">
            {{ device(s) }}
            <span v-if="s.current" class="ml-1 rounded bg-primary/10 px-1.5 py-0.5 text-caption font-medium text-primary">
              {{ t('ui.sessions.current') }}
            </span>
          </p>
          <p class="mt-0.5 break-words text-xs text-muted-foreground">
            {{ t(METHOD[s.authMethod] ?? METHOD.password) }}
            <template v-if="s.providerName"> · {{ s.providerName }}</template>
            <template v-if="s.ip"> · <span class="font-mono">{{ s.ip }}</span></template>
            · {{ s.lastSeenAt
              ? t('ui.sessions.lastSeen', { when: when(s.lastSeenAt) })
              : t('ui.sessions.signedIn', { when: when(s.createdAt) }) }}
          </p>
        </div>
        <Button
          v-if="!s.current"
          variant="outline"
          size="sm"
          class="shrink-0"
          :disabled="pending === s.id"
          @click="onRevoke(s.id)"
        >
          {{ t('ui.sessions.revoke') }}
        </Button>
      </li>
    </ul>
  </div>
</template>

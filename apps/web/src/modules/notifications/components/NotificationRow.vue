<script setup lang="ts">
/**
 * One inbox row: what happened, to what, how long ago.
 *
 * A button rather than a RouterLink even though it navigates, because clicking
 * it does two things — marks read and goes — and a link that also mutates
 * cannot be opened in a new tab honestly.
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import type { NotificationEntry } from '@knowledge/contracts'
import { agentRunTitle } from '@/shared/utils/agent-run-title'
import { formatDateTime, formatRelative } from '@/shared/utils/format'
import { actorLabel, UserAvatar, useMembers } from '@/entities/person'
import { notificationLink, notificationLook, notificationMessageKey } from '../model/notification-ui'

const props = defineProps<{ entry: NotificationEntry; compact?: boolean }>()
const emit = defineEmits<{ read: [string]; navigated: [] }>()

const { t } = useI18n()
const router = useRouter()
const { nameOf } = useMembers()

const look = computed(() => notificationLook(props.entry))
const href = computed(() => notificationLink(props.entry))
const unread = computed(() => props.entry.readAt === null)
const isRun = computed(() => props.entry.type.startsWith('agent.run.'))
const run = computed(() => isRun.value && href.value ? props.entry.agentRun : undefined)
const unavailable = computed(() => isRun.value && !run.value)
const title = computed(() => {
  if (run.value) return agentRunTitle(run.value, t('notifications.run.agent'))
  if (unavailable.value) return t('notifications.run.unavailable')
  return props.entry.title ?? t('notifications.untitled')
})
const outcome = computed(() => {
  if (!run.value) return ''
  const { status, findingCount, hasWarnings } = run.value
  const warning = hasWarnings ? t('notifications.run.warnings') : ''
  const summary = (result: string, action: string) => [result, warning, action].filter(Boolean).join(' · ')
  if (status === 'failed') return summary(t('ai.runs.status.failed'), t('notifications.run.activity'))
  if (status === 'cancelled') return summary(t('ai.runs.status.cancelled'), t('notifications.run.view'))
  if (!findingCount) return summary(t('notifications.run.none'), t('notifications.run.view'))
  return summary(t('ai.runs.findings', { count: findingCount }), t('notifications.run.review'))
})
/** Coalesced rows say so, rather than pretending to be a single event. */
const repeats = computed(() => {
  const n = props.entry.metadata.count
  return typeof n === 'number' && n > 1 ? n : null
})
const message = computed(() => {
  const key = notificationMessageKey(props.entry)
  const text = t(key)
  // An event type with no phrase of its own renders as itself rather than as a
  // raw message key, so an event shipped after this catalog is still legible
  // (the `labelFor` rule, applied to a key this module builds).
  return text === key ? props.entry.type : text
})

function open() {
  if (unread.value) emit('read', props.entry.id)
  if (href.value) {
    void router.push(href.value)
    emit('navigated')
  }
}
</script>

<template>
  <button
    type="button"
    :disabled="unavailable"
    class="flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors enabled:hover:bg-accent motion-reduce:transition-none focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none"
    :class="unread ? 'bg-primary/[0.04]' : ''"
    :title="formatDateTime(entry.createdAt)"
    @click="open"
  >
    <component :is="look.icon" class="mt-0.5 size-4 shrink-0" :class="look.class" />

    <span class="min-w-0 flex-1">
      <span class="flex items-baseline gap-1.5">
        <span class="text-sm" :class="[isRun ? 'line-clamp-2 wrap-anywhere' : 'truncate', unread ? 'font-medium text-foreground' : 'text-muted-foreground']">
          {{ title }}
        </span>
        <span v-if="repeats && !unavailable" class="shrink-0 text-micro tabular-nums text-muted-foreground">
          ×{{ repeats }}
        </span>
      </span>

      <span v-if="run" class="mt-0.5 block text-xs text-pretty text-muted-foreground">{{ outcome }}</span>
      <span v-else-if="!isRun" class="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
        <UserAvatar v-if="entry.actor" :user-id="entry.actor" :name="nameOf(entry.actor)" size="sm" />
        <span class="truncate">
          <template v-if="entry.actor">{{ nameOf(entry.actor) || actorLabel(entry.actor) }} · </template>{{ message }}
        </span>
      </span>
    </span>

    <!-- On the page the row is as wide as the content column, so the time goes
         to the right edge rather than onto a third line: a column of times is
         what makes an inbox scannable, and stacking it would leave that width
         empty. The popover keeps it off the row entirely (`compact`) — there is
         no room there for a second column. -->
    <span v-if="!compact" class="mt-0.5 shrink-0 text-caption text-muted-foreground tabular-nums">
      {{ formatRelative(entry.createdAt) }}
    </span>

    <span
      v-if="unread"
      class="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary"
      :aria-label="t('notifications.unreadMarker')"
    />
  </button>
</template>

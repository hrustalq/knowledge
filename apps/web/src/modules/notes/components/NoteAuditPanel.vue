<script setup lang="ts">
/**
 * What the note's audit says, and what it found (#1453, docs/features/88 §
 * Cross-workspace audit).
 *
 * Four states, each saying something different: `none` names why nothing was
 * read (`auditScope.mode = 'none'` is a switched-off audit, never “nothing
 * found”), `running` is a pass in flight, `failed` is the last one throwing —
 * and its retry is 5.3's control, so this panel says so instead of drawing a
 * dead button — and `ready` names the last read. `skipped[]` is named beside
 * the status: those workspaces were enumerated and not read, which is not the
 * same answer as an empty audit.
 *
 * A finding is a claim about one line of one workspace, so the groups are the
 * workspaces' (the roster names them; an id this reader no longer holds is
 * named as such, never invented). `withheld` renders its kind and state and
 * nothing else — the API strips the title, quote and link, and the UI must not
 * fill them back in. A visible page keeps the note's own words and links in a
 * new tab; a contradiction shows the page's verbatim quote.
 */
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  memoClock,
  type NoteAuditInfo,
  type NoteAuditScope,
  type NoteAuditStatus,
  type NoteFindingGroup,
  type NoteSegment,
} from '@knowledge/contracts'
import { formatDateTime } from '@/shared/utils/format'
import { usePersonalOnly } from '@/stores/auth'
import { useWorkspacesStore } from '@/stores/workspaces'
import {
  NOTE_AUDIT_STATUS_LABEL,
  NOTE_FINDING_KIND_LABEL,
  NOTE_FINDING_STATE_CLASS,
  NOTE_FINDING_STATE_LABEL,
} from '../model/note-ui'

const props = defineProps<{
  audit: NoteAuditInfo
  groups: NoteFindingGroup[]
  /** The stored narrow, so `none` can say whether auditing is off or simply hasn't run. */
  auditScope: NoteAuditScope | null
  /** The transcript, for a finding's time chip. */
  segments: readonly NoteSegment[]
  /** Whether the page has a mounted player to seek — false hides every chip. */
  audioAvailable: boolean
}>()

const emit = defineEmits<{ seek: [seconds: number] }>()

const { t } = useI18n()
// The roster is the shell's, not a new fetch per page: the store joins every
// caller onto one request.
const workspaces = useWorkspacesStore()
const personalOnly = usePersonalOnly()
onMounted(() => { if (!personalOnly.value) workspaces.ensureLoaded() })

const STATUS_CLASS: Record<NoteAuditStatus, string> = {
  none: 'text-muted-foreground',
  running: 'text-primary',
  ready: 'text-panel-tip-ink',
  failed: 'text-destructive',
}

/** A workspace id the roster does not know is one this reader has left — named as that, never guessed. */
function workspaceName(workspaceId: string): string {
  return workspaces.items.find((workspace) => workspace.workspaceId === workspaceId)?.name
    ?? t('notes.detail.audit.unknownWorkspace')
}

const skippedNames = computed(() => props.audit.skipped.map(workspaceName))
const total = computed(() => props.groups.reduce((count, group) => count + group.findings.length, 0))

/** Why nothing was read: the note's own narrow, or simply that no pass has looked. */
const noneReason = computed(() =>
  props.auditScope?.mode === 'none' ? t('notes.detail.audit.noneOff') : t('notes.detail.audit.noneNever'),
)

/** Where a line begins; an index the transcript does not carry starts at zero. */
function startOf(i: number): number {
  return props.segments.find((s) => s.i === i)?.start ?? 0
}
</script>

<template>
  <section class="space-y-4" :aria-label="t('notes.detail.tab.audit')">
    <div class="space-y-1">
      <p class="text-sm font-medium" :class="STATUS_CLASS[audit.status]">
        {{ t(NOTE_AUDIT_STATUS_LABEL[audit.status]) }}
      </p>
      <p v-if="audit.status === 'none'" class="text-muted-foreground text-sm">{{ noneReason }}</p>
      <p v-else-if="audit.status === 'running'" class="text-muted-foreground text-sm">{{ t('notes.detail.audit.running') }}</p>
      <p v-else-if="audit.status === 'failed'" class="text-muted-foreground text-sm">{{ t('notes.detail.audit.failed') }}</p>
      <p v-else-if="audit.auditedAt" class="text-muted-foreground text-sm">
        {{ t('notes.detail.audit.ready', { when: formatDateTime(audit.auditedAt) }) }}
      </p>
      <!-- Enumerated and not read — a partial audit says it is partial. -->
      <p v-if="audit.skipped.length" class="text-muted-foreground text-sm">
        {{ t('notes.detail.audit.skipped', { workspaces: skippedNames.join(', ') }) }}
      </p>
    </div>

    <p v-if="audit.status === 'ready' && !total" class="text-muted-foreground text-sm">
      {{ t('notes.detail.audit.empty') }}
    </p>

    <div v-for="group in groups" :key="group.workspaceId" class="space-y-1.5">
      <h3 class="font-display text-sm font-semibold">{{ workspaceName(group.workspaceId) }}</h3>
      <ul class="divide-y rounded-lg border bg-card">
        <li
          v-for="finding in group.findings"
          :key="finding.findingId"
          :data-finding="finding.findingId"
          class="space-y-1.5 px-3 py-2"
        >
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span class="font-medium">{{ t(NOTE_FINDING_KIND_LABEL[finding.kind]) }}</span>
            <span :class="NOTE_FINDING_STATE_CLASS[finding.state]">{{ t(NOTE_FINDING_STATE_LABEL[finding.state]) }}</span>
            <button
              v-if="audioAvailable"
              type="button"
              class="hover:bg-accent focus-visible:ring-ring rounded-full border px-2 py-0.5 font-mono tabular-nums outline-none focus-visible:ring-2"
              :aria-label="t('notes.detail.seek', { time: memoClock(startOf(finding.segmentIndex)) })"
              @click="emit('seek', startOf(finding.segmentIndex))"
            >{{ memoClock(startOf(finding.segmentIndex)) }}</button>
          </div>
          <!-- A visible page: the API named it, and a new tab is the way to it.
               The note's own words stay the label; the title is the page's. -->
          <a
            v-if="finding.url"
            :href="finding.url"
            target="_blank"
            rel="noopener noreferrer"
            class="text-primary text-sm font-medium hover:underline"
          >{{ finding.title ?? t('notes.detail.audit.openPage') }}</a>
          <p v-else-if="finding.title" class="text-sm font-medium">{{ finding.title }}</p>
          <!-- `withheld` carries no title, quote or link: the API stripped them,
               and this page must not fill them in. -->
          <p v-if="finding.quote" class="text-muted-foreground border-l-2 pl-2 text-sm italic">{{ finding.quote }}</p>
          <p v-if="finding.state === 'withheld'" class="text-muted-foreground text-xs">{{ t('notes.detail.audit.withheld') }}</p>
        </li>
      </ul>
    </div>
  </section>
</template>

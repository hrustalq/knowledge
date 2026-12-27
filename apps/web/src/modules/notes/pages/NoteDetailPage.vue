<script setup lang="ts">
/**
 * /notes/:id (#1453, docs/features/88): one note, and what its audit made of it.
 *
 * The memo detail's shape, at the layout's own breakpoint: the transcript is the
 * reading surface and the rail beside it, from `xl`, carries the player and four
 * tabs — Summary, Audit, Error analysis, References. Below `xl` the rail comes
 * first (`order-first`), because a long transcript above the controls puts them
 * a scroll away.
 *
 * Read-only until 5.3 (#1453): the head's `#actions` now carries `NoteActions`
 * (#1454) — the audit run again, the note filed or unfiled, a retry on a
 * transcription that failed and delete. Delete confirms by title and leaves for
 * the library; a write that keeps the note refreshes its own query and the
 * poll below follows the work it started.
 *
 * The page's one move is the link between the rail and the transcript — a
 * finding's or a citation's time chip seeks the player, and an analysis citation
 * jumps to the finding row it rests on. Time chips exist only while the note
 * has bytes a player can fetch (`audioAvailable`); a pasted note has none, and a
 * chip that seeks nothing would be a lie.
 *
 * Nothing about the tab lives in the URL: no `?tab=` is generated this phase, and
 * a link the page does not produce is a promise it cannot keep. A reload opens
 * Summary.
 */
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { useQuery } from '@tanstack/vue-query'
import { NotebookPen } from 'lucide-vue-next'
import {
  memoClock,
  type NoteAuditInfo,
  type NoteDetailResponse,
  type NoteFindingKind,
  type NoteFindingView,
  type NoteSegment,
} from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { apiUrl } from '@/shared/api/api'
import { formatDateTime } from '@/shared/utils/format'
import { PageLayout, PageState, PageTabs, panelId, tabId, type PageTab } from '@knowledge/ui/layout'
import { Badge } from '@knowledge/ui/badge'
import { useAuthStore, usePersonalOnly } from '@/stores/auth'
import { UserAvatar, useMembers } from '@/entities/person'
import { useTranscriptPlayback } from '@/shared/composables/use-transcript-playback'
import { speakerChip } from '@/shared/utils/speaker-chip'
import NoteActions from '../components/NoteActions.vue'
import NoteTranscript from '../components/NoteTranscript.vue'
import NoteAuditPanel from '../components/NoteAuditPanel.vue'
import NoteErrorAnalysis from '../components/NoteErrorAnalysis.vue'
import NoteReferences from '../components/NoteReferences.vue'
import {
  NOTE_SOURCE_LABEL,
  NOTE_STATUS_CLASS,
  NOTE_STATUS_ICON,
  NOTE_STATUS_LABEL,
  isNoteInFlight,
} from '../model/note-ui'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const id = computed(() => String(route.params.id))

/** The switch, read as the API reports it: an absent value is off, never “unknown”. */
const auth = useAuthStore()
const personalOnly = usePersonalOnly()
const notesOn = computed(() => auth.me?.notesEnabled === true)

/**
 * The note, polled while a machine step is moving or a pass is running — and
 * never otherwise: a `draft` waits for its owner's upload, and a settled note
 * only changes when the auditor does.
 */
const noteQuery = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/notes/{id}', { path: { id: id.value } }),
    enabled: notesOn.value,
    refetchInterval: (q: { state: { data: unknown } }) => {
      const note = (q.state.data as NoteDetailResponse | undefined)?.note
      return note && (isNoteInFlight(note.status) || note.audit?.status === 'running') ? 3000 : false
    },
  })),
)
const note = computed(() => (noteQuery.data.value as NoteDetailResponse | undefined)?.note)
const transcript = computed<readonly NoteSegment[]>(() => note.value?.transcript ?? [])
const groups = computed(() => note.value?.findings ?? [])
const references = computed(() => note.value?.references ?? [])
const analysis = computed(() => note.value?.errorAnalysis ?? null)
/** The API always sends the block on a detail read; an absent one reads as “no pass”, never as “audited”. */
const audit = computed<NoteAuditInfo>(() => note.value?.audit ?? { status: 'none', auditedAt: null, skipped: [] })
const audioAvailable = computed(() => note.value?.audioAvailable === true)

const player = ref<HTMLAudioElement | null>(null)
const { playing, seek, onTime } = useTranscriptPlayback(transcript, player)

/** The route's 302 to a signed URL can answer 410/404 once the bytes are gone; the transcript stays. */
const audioGone = ref(false)
const playable = computed(() => audioAvailable.value && !audioGone.value)

/* ------------------------------------------------------------------- tabs */

type NoteTab = 'summary' | 'audit' | 'analysis' | 'references'
const tab = ref<NoteTab>('summary')

const findingsCount = computed(() => groups.value.reduce((count, group) => count + group.findings.length, 0))
const tabs = computed<PageTab<NoteTab>[]>(() => [
  { key: 'summary', label: t('notes.detail.tab.summary') },
  { key: 'audit', label: t('notes.detail.tab.audit'), count: findingsCount.value },
  { key: 'analysis', label: t('notes.detail.tab.analysis') },
  { key: 'references', label: t('notes.detail.tab.references'), count: references.value.length },
])

watch(id, () => {
  tab.value = 'summary'
  audioGone.value = false
})

/* ---------------------------------------------------------------- findings */

const findingsById = computed(() => {
  const map = new Map<string, NoteFindingView>()
  for (const group of groups.value) for (const finding of group.findings) map.set(finding.findingId, finding)
  return map
})

/**
 * The analysis's citations, resolved against the findings this read rendered:
 * the kind labels the jump link, and the line's time names it when there is a
 * player. An id with no row is counted by the panel, never linked.
 */
const citations = computed(() => {
  const resolved: Array<{ id: string; kind: NoteFindingKind; time: string | null }> = []
  let unresolved = 0
  for (const findingId of analysis.value?.findingIds ?? []) {
    const finding = findingsById.value.get(findingId)
    if (!finding) {
      unresolved += 1
      continue
    }
    const at = transcript.value.find((segment) => segment.i === finding.segmentIndex)
    resolved.push({
      id: findingId,
      kind: finding.kind,
      time: playable.value && at ? memoClock(at.start) : null,
    })
  }
  return { resolved, unresolved }
})

/**
 * A citation's link: the Audit tab, then the matching row. A row that is a link
 * is focused after the scroll, so a keyboard reader lands on the thing they
 * asked for rather than on the top of the panel.
 */
function openFinding(findingId: string) {
  tab.value = 'audit'
  void nextTick(() => {
    const row = document.querySelector<HTMLElement>(`[data-finding="${findingId}"]`)
    if (!row) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    row.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' })
    // The row may be the link itself, or carry one; either way the keyboard
    // lands on the control the citation promised, not on the panel's top.
    const link = row.matches('a[href]') ? row : row.querySelector<HTMLElement>('a[href]')
    link?.focus()
  })
}

/** When the thing happened, not when the row was made; the template renders this only with a note. */
const happenedAt = computed(() => note.value?.occurredAt ?? note.value?.createdAt ?? '')

/**
 * Who the source system said was in the room, joined for the meta line (#1474).
 * Empty for a note the source named nobody in, and the span is then not
 * rendered at all — an empty "Participants:" would be a label with nothing
 * behind it.
 */
const participantNames = computed(() => (note.value?.participants ?? []).map((person) => person.name).join(', '))

/**
 * The rail's speaker rows (#1573, docs/features/89 § Matches): the same chips
 * the memo panel prints, resolved by the API from `notes.speaker_matches`, with
 * no Select and no answers — a note has no choices column and no write route,
 * so a correction stays memo-only. The roster lookup follows the note's own
 * workspace, because a note is owner-scoped and may be filed elsewhere than the
 * shell's selection.
 */
const { memberOf, nameOf } = useMembers(() => personalOnly.value ? null : note.value?.workspaceId)
const speakers = computed(() => note.value?.speakers ?? [])
const matchOf = computed(() => new Map((note.value?.matches ?? []).map((m) => [m.label, m])))
const speakerRows = computed(() => speakers.value.map((speaker) => ({
  speaker,
  chip: speakerChip(speaker, matchOf.value.get(speaker.label), nameOf),
})))

/** The note is gone: the actions already invalidated the library, so leaving is the whole move. */
function onDeleted() {
  void router.push('/notes')
}
</script>

<template>
  <!-- The switch is off for this person: said the way the library says it,
       rather than as a bare 404 the rail never linked to. -->
  <PageLayout v-if="!notesOn" variant="detail" :title="t('notes.title')">
    <PageState state="empty" :icon="NotebookPen" :title="t('notes.offTitle')" :description="t('notes.off')">
      <template #actions>
        <RouterLink v-if="!personalOnly" to="/settings/features" class="text-primary text-sm font-medium underline-offset-4 hover:underline">
          {{ t('notes.offAction') }}
        </RouterLink>
      </template>
    </PageState>
  </PageLayout>

  <PageState v-else-if="noteQuery.isPending.value" state="loading" :rows="6" row-class="h-6" />
  <PageState v-else-if="noteQuery.isError.value" state="error" :error="noteQuery.error.value" />

  <PageLayout v-else-if="note" variant="detail" :title="note.title">
    <template #status>
      <span class="inline-flex items-center gap-1.5 text-sm" :class="NOTE_STATUS_CLASS[note.status]">
        <component
          :is="NOTE_STATUS_ICON[note.status]"
          class="size-4"
          :class="isNoteInFlight(note.status) ? 'motion-safe:animate-spin' : ''"
          aria-hidden="true"
        />
        {{ t(NOTE_STATUS_LABEL[note.status]) }}
      </span>
    </template>
    <template #meta>
      <p class="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span>{{ formatDateTime(happenedAt) }}</span>
        <span>{{ t(NOTE_SOURCE_LABEL[note.source]) }}</span>
        <!-- #1474: who the source system said was in the room, as it named them.
             A note with none prints no line at all. -->
        <span v-if="participantNames">{{ t('notes.detail.participants', { names: participantNames }) }}</span>
      </p>
    </template>

    <!-- The verbs (#1454): the whole group is the head's, not the rail's, so a
         person finds them where every page keeps its actions. -->
    <template #actions>
      <NoteActions :note="note" @deleted="onDeleted" />
    </template>

    <NoteTranscript
      :segments="transcript"
      :audio-available="playable"
      :playing="playing"
      @seek="seek"
    />

    <template #rail>
      <!-- Sticky, and scrolling on its own once taller than the viewport. Beside
           the transcript only from xl (PageLayout's rail step); below it stays
           first, as on a phone. -->
      <aside class="order-first space-y-4 xl:sticky xl:top-6 xl:order-none xl:max-h-[calc(100dvh-7rem)] xl:overflow-y-auto xl:pr-1">
        <div v-if="playable" class="space-y-2">
          <audio
            ref="player"
            class="w-full"
            controls
            preload="metadata"
            :src="apiUrl(`/v1/notes/${note.noteId}/audio`)"
            @timeupdate="onTime"
            @error="audioGone = true"
          />
        </div>
        <!-- The bytes are gone (410/404 from the route, or retention): the
             player goes, the transcript stays. -->
        <p v-else-if="audioGone" class="text-muted-foreground rounded-md border px-3 py-2 text-sm">
          {{ t('notes.detail.audioGone') }}
        </p>
        <!-- An audio note with no bytes stored — a link never kept, or a recording
             removed earlier — says so plainly instead of drawing a dead player. -->
        <p
          v-else-if="note.source === 'audio' && note.status !== 'draft'"
          class="text-muted-foreground rounded-md border px-3 py-2 text-sm"
        >{{ t('notes.detail.audioNotStored') }}</p>

        <!-- Who was in the room and who spoke (#1573), read-only: the roster the
             note stored and one chip per transcript label, resolved by the API.
             A note has no choices, so there is no Select and no answer here —
             corrections stay on the memo. -->
        <section
          v-if="(note.participants?.length ?? 0) || speakerRows.length"
          class="space-y-3"
          aria-labelledby="speakers-heading"
        >
          <h2 id="speakers-heading" class="font-display text-base font-semibold">{{ t('speakers.title') }}</h2>
          <div v-if="note.participants?.length" class="space-y-1.5">
            <h3 class="text-muted-foreground text-xs font-medium tracking-wide uppercase">{{ t('speakers.roster.title') }}</h3>
            <ul class="space-y-1.5">
              <li v-for="(p, i) in note.participants" :key="i" class="flex items-center gap-2">
                <UserAvatar v-if="p.userId" :user-id="p.userId" :name="nameOf(p.userId)" :src="memberOf(p.userId)?.avatarUrl" size="sm" />
                <span class="min-w-0 flex-1 truncate text-sm" :title="p.name">{{ p.name }}</span>
                <Badge variant="secondary">{{ t(`speakers.roster.source.${p.source}`) }}</Badge>
                <Badge :variant="p.external ? 'outline' : 'secondary'">{{ t(p.external ? 'speakers.roster.guest' : 'speakers.roster.member') }}</Badge>
              </li>
            </ul>
          </div>
          <ul v-if="speakerRows.length" class="space-y-2">
            <li v-for="row in speakerRows" :key="row.speaker.label" class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <UserAvatar v-if="row.speaker.userId" :user-id="row.speaker.userId" :name="row.chip.name ?? row.speaker.label" :src="memberOf(row.speaker.userId)?.avatarUrl" size="sm" />
                <span class="min-w-0 flex-1 truncate text-sm" :title="row.chip.label">
                  {{ row.chip.name ?? row.chip.label }}<template v-if="row.chip.suggested">?</template>
                </span>
                <Badge variant="secondary">{{ t(`speakers.source.${row.chip.source}`) }}</Badge>
                <template v-if="row.chip.confidence !== null">
                  <span class="text-muted-foreground text-xs tabular-nums" aria-hidden="true">{{ row.chip.confidence.toFixed(2) }}</span>
                  <span class="sr-only">{{ t('speakers.confidence', { value: row.chip.confidence.toFixed(2) }) }}</span>
                </template>
              </div>
            </li>
          </ul>
          <p class="text-muted-foreground text-xs">{{ t('notes.detail.speakers.hint') }}</p>
        </section>

        <!-- A note that is not ready has no tabs to open: its state is the whole
             rail, and no tab pretends to have content. -->
        <section
          v-if="note.status !== 'ready'"
          class="bg-card space-y-2 rounded-lg border p-4"
          :aria-label="t('notes.detail.state.title')"
        >
          <div class="flex items-center gap-1.5 text-sm" :class="NOTE_STATUS_CLASS[note.status]">
            <component :is="NOTE_STATUS_ICON[note.status]" class="size-4" aria-hidden="true" />
            <span class="font-medium">{{ t(NOTE_STATUS_LABEL[note.status]) }}</span>
          </div>
          <p class="text-sm">{{ t(`notes.detail.state.${note.status}`) }}</p>
          <p v-if="note.stage" class="text-muted-foreground text-sm">
            {{ t('notes.detail.state.stage', { stage: note.stage }) }}
          </p>
          <p v-if="note.error" class="text-muted-foreground text-sm">
            {{ t('notes.detail.state.error', { error: note.error }) }}
          </p>
        </section>

        <template v-else>
          <PageTabs v-model="tab" :tabs="tabs" :label="t('notes.detail.tabs')" />
          <div :id="panelId(tab)" role="tabpanel" :aria-labelledby="tabId(tab)" class="space-y-3">
            <template v-if="tab === 'summary'">
              <p v-if="note.summary" class="text-sm leading-relaxed">{{ note.summary }}</p>
              <p v-else class="text-muted-foreground text-sm">{{ t('notes.detail.summaryNone') }}</p>
            </template>

            <NoteAuditPanel
              v-else-if="tab === 'audit'"
              :audit="audit"
              :groups="groups"
              :audit-scope="note.auditScope"
              :segments="transcript"
              :audio-available="playable"
              @seek="seek"
            />

            <NoteErrorAnalysis
              v-else-if="tab === 'analysis'"
              :analysis="analysis"
              :audited-at="audit.auditedAt"
              :citations="citations.resolved"
              :unresolved="citations.unresolved"
              @jump="openFinding"
            />

            <NoteReferences v-else :references="references" />
          </div>
        </template>
      </aside>
    </template>
  </PageLayout>
</template>

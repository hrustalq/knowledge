<script setup lang="ts">
/**
 * One note in the library (#1452, docs/features/88): its title, where it came
 * from, what state it is in, where it is filed, and when it happened.
 *
 * A row is **not a link yet** — `/notes/:id` is 5.2's route, and a link to a
 * route that does not exist is worse than no link. A search hit passes its
 * `snippet`, which is the line that matched, under the title.
 *
 * The state tells the truth about work: a `failed` note names the `stage` it
 * failed at, and a `draft` says the upload never finished — the two states a
 * person can act on, and the two a bare “Failed” would hide.
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { NoteInfo } from '@knowledge/contracts'
import { Badge } from '@knowledge/ui/badge'
import { formatDateTime, formatRelative } from '@/shared/utils/format'
import { NOTE_SOURCE_LABEL, NOTE_STATUS_CLASS, NOTE_STATUS_ICON, NOTE_STATUS_LABEL, isNoteInFlight } from '../model/note-ui'

const props = defineProps<{ note: NoteInfo; snippet?: string }>()

const { t } = useI18n()

/** When the thing happened, not when the row was made. */
const when = computed(() => props.note.occurredAt ?? props.note.createdAt)
</script>

<template>
  <li class="flex items-start gap-3 px-4 py-3">
    <component
      :is="NOTE_STATUS_ICON[note.status]"
      class="mt-0.5 size-4 shrink-0"
      :class="[NOTE_STATUS_CLASS[note.status], isNoteInFlight(note.status) ? 'motion-safe:animate-spin' : '']"
      aria-hidden="true"
    />
    <div class="min-w-0 flex-1">
      <p class="truncate font-medium">{{ note.title }}</p>
      <!-- Why a search found it: the transcript line the query matched. -->
      <p v-if="snippet" class="text-muted-foreground mt-0.5 line-clamp-2 text-sm">{{ snippet }}</p>
      <p class="text-muted-foreground mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <Badge variant="secondary">{{ t(NOTE_SOURCE_LABEL[note.source]) }}</Badge>
        <span :class="NOTE_STATUS_CLASS[note.status]">{{ t(NOTE_STATUS_LABEL[note.status]) }}</span>
        <span v-if="note.status === 'failed' && note.stage">· {{ t('notes.stage', { stage: note.stage }) }}</span>
        <span v-else-if="note.status === 'draft'">· {{ t('notes.draftHint') }}</span>
        <!-- A project name the read resolved; a filing with no readable name
             reads as the neutral chip, and an unfiled note as neither. -->
        <Badge v-if="note.projectName" variant="outline">{{ note.projectName }}</Badge>
        <Badge v-else-if="note.projectId" variant="outline">{{ t('notes.list.filed') }}</Badge>
        <span :title="formatDateTime(when)">{{ formatRelative(when) }}</span>
      </p>
    </div>
  </li>
</template>

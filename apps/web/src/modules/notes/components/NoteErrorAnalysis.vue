<script setup lang="ts">
/**
 * The auditor's stored error analysis (#1453, docs/features/88 § Cross-workspace
 * audit): what the note reports going wrong, why the pages the pass read say it
 * happened, and what to do about it — the three fields, as prose.
 *
 * Every claim in it cites a finding that pass persisted, so each citation is a
 * jump link into the Audit tab rather than a footnote the reader cannot follow.
 * A cited id with no row on this read is counted, never drawn as a dead link.
 * `null` is an explicit state — the last pass produced no analysis — and it
 * names the last read when there was one, because “no analysis” and “no audit”
 * are different answers.
 */
import { useI18n } from 'vue-i18n'
import type { NoteErrorAnalysis, NoteFindingKind } from '@knowledge/contracts'
import { formatDateTime } from '@/shared/utils/format'
import { NOTE_FINDING_KIND_LABEL } from '../model/note-ui'

defineProps<{
  analysis: NoteErrorAnalysis | null
  /** The last pass that read anything, so the empty state can say when. */
  auditedAt: string | null
  /** Each stored citation resolved against a finding row this read rendered. */
  citations: ReadonlyArray<{ id: string; kind: NoteFindingKind; time: string | null }>
  /** Citations whose finding has no row on this read — counted, never linked. */
  unresolved: number
}>()

const emit = defineEmits<{ jump: [findingId: string] }>()

const { t } = useI18n()
</script>

<template>
  <section class="space-y-4" :aria-label="t('notes.detail.tab.analysis')">
    <div v-if="!analysis" class="space-y-1">
      <p class="text-sm">{{ t(auditedAt ? 'notes.detail.analysis.none' : 'notes.detail.analysis.noneEver') }}</p>
      <p v-if="auditedAt" class="text-muted-foreground text-sm">{{ t('notes.detail.analysis.lastRead', { when: formatDateTime(auditedAt) }) }}</p>
    </div>

    <template v-else>
      <div class="space-y-1">
        <h3 class="font-display text-sm font-semibold">{{ t('notes.detail.analysis.wentWrong') }}</h3>
        <p class="text-sm leading-relaxed">{{ analysis.wentWrong }}</p>
      </div>
      <div class="space-y-1">
        <h3 class="font-display text-sm font-semibold">{{ t('notes.detail.analysis.cause') }}</h3>
        <p class="text-sm leading-relaxed">{{ analysis.cause }}</p>
      </div>
      <div class="space-y-1">
        <h3 class="font-display text-sm font-semibold">{{ t('notes.detail.analysis.fix') }}</h3>
        <p class="text-sm leading-relaxed">{{ analysis.fix }}</p>
      </div>
      <div v-if="citations.length || unresolved" class="flex flex-wrap items-center gap-1.5">
        <span class="text-muted-foreground text-xs">{{ t('notes.detail.analysis.cites') }}</span>
        <button
          v-for="(citation, index) in citations"
          :key="citation.id"
          type="button"
          class="hover:bg-accent focus-visible:ring-ring rounded-full border px-2 py-0.5 text-xs outline-none focus-visible:ring-2"
          :aria-label="t('notes.detail.analysis.cite', { n: index + 1 })"
          @click="emit('jump', citation.id)"
        >
          {{ t(NOTE_FINDING_KIND_LABEL[citation.kind]) }}<template v-if="citation.time"> · {{ citation.time }}</template>
        </button>
        <span v-if="unresolved" class="text-muted-foreground text-xs">
          {{ t('notes.detail.analysis.unresolved', { count: unresolved }) }}
        </span>
      </div>
    </template>
  </section>
</template>

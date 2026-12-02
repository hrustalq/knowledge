<script setup lang="ts">
/**
 * A note's transcript as a reader moves through it (#1453, docs/features/88).
 *
 * The rail decides when a line is a control: a time chip appears only when the
 * note has a recording a player can fetch now (`audioAvailable`), because a
 * pasted transcript has no timings and a chip on a line whose recording is gone
 * would be a promise the page cannot keep. The line under the playhead is
 * marked with `aria-current` and the primary ink, never colour alone.
 */
import { useI18n } from 'vue-i18n'
import { memoClock, type NoteSegment } from '@knowledge/contracts'

defineProps<{
  segments: readonly NoteSegment[]
  /** Whether the page has a mounted player to seek — false hides every chip. */
  audioAvailable: boolean
  /** The line under the playhead, or null. */
  playing: number | null
}>()

const emit = defineEmits<{ seek: [seconds: number] }>()

const { t } = useI18n()
</script>

<template>
  <section :aria-label="t('notes.detail.transcript')">
    <h2 class="font-display mb-3 text-base font-semibold">{{ t('notes.detail.transcript') }}</h2>
    <p v-if="!segments.length" class="text-muted-foreground text-sm">{{ t('notes.detail.noTranscript') }}</p>
    <ol v-else class="-mx-2 space-y-0.5">
      <li v-for="s in segments" :key="s.i">
        <button
          v-if="audioAvailable"
          type="button"
          :data-segment="s.i"
          class="group focus-visible:ring-ring grid w-full grid-cols-[3.75rem_minmax(0,1fr)] gap-3 rounded-md px-2 py-1 text-left outline-none focus-visible:ring-2"
          :class="playing === s.i ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/60'"
          :aria-current="playing === s.i ? 'true' : undefined"
          :aria-label="`${t('notes.detail.seek', { time: memoClock(s.start) })}: ${s.text}`"
          @click="emit('seek', s.start)"
        >
          <span
            class="pt-0.5 font-mono text-xs tabular-nums"
            :class="playing === s.i ? 'text-primary font-semibold' : 'text-muted-foreground group-hover:text-foreground'"
          >{{ memoClock(s.start) }}</span>
          <span class="leading-relaxed" :class="playing === s.i ? 'text-foreground' : ''">
            <span v-if="s.speaker" class="font-medium">{{ s.speaker }}: </span>{{ s.text }}
          </span>
        </button>
        <!-- No recording a player can fetch: no time column at all, because it
             would be either a dead control or an invented `0:00`. -->
        <div
          v-else
          class="rounded-md px-2 py-1"
          :class="playing === s.i ? 'bg-accent text-accent-foreground' : ''"
          :aria-current="playing === s.i ? 'true' : undefined"
        >
          <span class="leading-relaxed">
            <span v-if="s.speaker" class="font-medium">{{ s.speaker }}: </span>{{ s.text }}
          </span>
        </div>
      </li>
    </ol>
  </section>
</template>

<script setup lang="ts">
/**
 * The recording half of a note create (#1454, docs/features/88 § Changes 1 and
 * § Shared, not copied): pick or drop a file, refuse a format the pipeline does
 * not take, read the length the file declares, and show what is moving.
 *
 * **It does not own the HTTP.** The reserve → presigned PUT → finalize sequence
 * lives in the dialog, because the create body carries the form's title, date
 * and filing — a picker that owned the call would have to be handed the whole
 * form. What this owns is the one refusal the browser can make alone: the
 * extension, checked against the same `NOTE_FORMATS` the API refuses by.
 *
 * It invents no size or length ceiling: those belong to the reserve
 * (`error.note.tooLarge` / `tooLong`), which reads the deployment's own limits,
 * and guessed caps here would refuse a file the server would have taken.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { FileAudio, X } from 'lucide-vue-next'
import { NOTE_FORMATS, noteExtensionFor } from '@knowledge/contracts'
import { formatBytes, formatDuration } from '@/shared/utils/format'
import { readDurationSeconds } from '@/shared/utils/audio-duration'
import { Button } from '@knowledge/ui/button'

const props = withDefaults(
  defineProps<{
    /** The recording the dialog holds; null until one is picked or after it is cleared. */
    file: File | null
    /** What the browser read from the file, when it could. */
    durationSeconds: number | null
    /** 0..1, from the dialog's presigned PUT — drawn only while `uploading`. */
    progress?: number
    uploading?: boolean
    disabled?: boolean
  }>(),
  { progress: 0, uploading: false, disabled: false },
)

const emit = defineEmits<{
  pick: [file: File, durationSeconds: number | null]
  clear: []
}>()

const { t } = useI18n()

const input = ref<HTMLInputElement | null>(null)
const dragging = ref(false)
/** The browser is decoding the file's length; a second pick waits for it. */
const reading = ref(false)
/** The local refusal — shown here, beside the control that made it, not as a toast. */
const refusal = ref<string | null>(null)

const accept = NOTE_FORMATS.flatMap((format) => [format.extension, ...format.contentTypes]).join(',')
const accepted = NOTE_FORMATS.map((format) => format.extension).join(', ')
const busy = computed(() => props.uploading || reading.value)

async function take(file: File | undefined) {
  if (!file || busy.value || props.disabled) return
  const name = file.name
  if (!noteExtensionFor(name, file.type)) {
    refusal.value = t('notes.upload.unsupported', { name, accepted })
    return
  }
  refusal.value = null
  reading.value = true
  try {
    // The same reader the memo uploader uses: a declared length is a refusal
    // the reserve makes, not a second guess here.
    const seconds = await readDurationSeconds(file)
    emit('pick', file, seconds)
  } finally {
    reading.value = false
    // So picking the same file again re-fires `change`.
    if (input.value) input.value.value = ''
  }
}

function onDrop(event: DragEvent) {
  dragging.value = false
  void take(event.dataTransfer?.files?.[0])
}
</script>

<template>
  <div class="space-y-2">
    <div
      class="rounded-lg border border-dashed p-4 transition-colors"
      :class="dragging ? 'border-primary bg-accent/40' : 'bg-card'"
      @dragover.prevent="dragging = !busy && !disabled"
      @dragleave.prevent="dragging = false"
      @drop.prevent="onDrop"
    >
      <!-- Nothing picked yet: one button, the drop hint, and what is accepted. -->
      <div v-if="!file" class="flex flex-col gap-2">
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button type="button" variant="outline" :disabled="disabled || busy" @click="input?.click()">
            <FileAudio class="size-4" aria-hidden="true" />
            {{ t('notes.upload.cta') }}
          </Button>
          <span class="text-muted-foreground text-sm">{{ t('notes.upload.drop') }}</span>
        </div>
        <p class="text-muted-foreground text-xs">{{ t('notes.upload.hint', { formats: accepted }) }}</p>
      </div>

      <!-- Picked: what it is, how long it is, and how far the bytes have got. -->
      <div v-else class="space-y-2" aria-live="polite">
        <div class="flex items-start gap-2">
          <FileAudio class="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium">{{ file.name }}</p>
            <p class="text-muted-foreground text-xs">
              {{ formatBytes(file.size) }}
              <template v-if="durationSeconds !== null"> · {{ formatDuration(durationSeconds * 1000) }}</template>
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            class="text-muted-foreground shrink-0"
            :disabled="uploading"
            :aria-label="t('notes.upload.clear')"
            @click="emit('clear')"
          >
            <X class="size-4" aria-hidden="true" />
          </Button>
        </div>
        <p v-if="reading" class="text-muted-foreground text-xs">{{ t('notes.upload.reading') }}</p>
        <template v-else-if="uploading">
          <div class="text-muted-foreground flex items-center justify-between gap-3 text-xs">
            <span class="min-w-0 truncate">{{ t('notes.upload.uploading', { name: file.name }) }}</span>
            <span class="shrink-0 tabular-nums">{{ Math.round(progress * 100) }}%</span>
          </div>
          <div
            class="bg-muted h-1.5 overflow-hidden rounded-full"
            role="progressbar"
            :aria-valuenow="Math.round(progress * 100)"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-label="t('notes.upload.uploading', { name: file.name })"
          >
            <div class="bg-primary h-full transition-[width] duration-200" :style="{ width: `${Math.round(progress * 100)}%` }" />
          </div>
        </template>
      </div>

      <input
        ref="input"
        type="file"
        class="sr-only"
        :accept="accept"
        tabindex="-1"
        :disabled="disabled || busy"
        @change="take(($event.target as HTMLInputElement).files?.[0])"
      />
    </div>

    <!-- The refusal is the form's, not a toast's: the fix is on this screen. -->
    <p v-if="refusal" role="alert" class="text-destructive text-sm">{{ refusal }}</p>
  </div>
</template>

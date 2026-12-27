<script setup lang="ts">
/**
 * One note, two sources (#1454, docs/features/88 § Changes 1–2): a `Dialog`
 * whose tabs choose between pasting a transcript and uploading a recording, and
 * whose form — title, when it happened, filing — is shared by both. Switching
 * tabs keeps that form; only the source pane changes.
 *
 * **The dialog owns the audio sequence**, not `NoteUpload`: the create body
 * carries this form's title, date and filing, and a picker that also owned
 * `POST /v1/notes` would have to be handed the whole form to build one. So the
 * order is fixed here — create (the reserve answers the PUT) → the bytes →
 * finalize — built from the shared `presignedPut` and the shared duration
 * reader rather than copied from `MemoUpload.vue`.
 *
 * A single source, always: the body is built from a discriminated union
 * (`note-create.ts`), so neither both nor neither is expressible. No
 * `audioUrl` — that door is the API's and the MCP's — and no `language`: a
 * pasted note's is not asked by the epic, an audio note's is the transcriber's.
 *
 * Both sources answer a note, not a finished transcript: the dialog navigates
 * to `/notes/:id` and the page's own poll follows the work. A failure stays in
 * the dialog, as a callout — the form keeps the title, the text, the file and
 * the filing, so a retry costs one click, and on an audio create the draft note
 * is already listed as `draft` if the bytes never landed.
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useQueryClient } from '@tanstack/vue-query'
import type { CreateNoteResponse } from '@knowledge/contracts'
import { request } from '@/shared/api/client'
import { errorMessage } from '@/shared/api/errors'
import { isApiRequestError } from '@/shared/api/queries'
import { presignedPut } from '@/shared/api/presigned-put'
import { useAuthStore, usePersonalOnly } from '@/stores/auth'
import { Button } from '@knowledge/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@knowledge/ui/dialog'
import { Input } from '@knowledge/ui/input'
import { Label } from '@knowledge/ui/label'
import { Textarea } from '@knowledge/ui/textarea'
import { PageTabs, panelId, tabId, type PageTab } from '@knowledge/ui/layout'
import NoteFilingPicker from './NoteFilingPicker.vue'
import NoteUpload from './NoteUpload.vue'
import { buildCreateBody, type NoteDraftSource, type NoteFiling } from '../model/note-create'

const open = defineModel<boolean>('open', { required: true })

const { t } = useI18n()
const router = useRouter()
const queryClient = useQueryClient()
const auth = useAuthStore()
const personalOnly = usePersonalOnly()

/* ---------------------------------------------------------------- the form */

type CreateTab = 'transcript' | 'recording'
const SCOPE = 'note-create'
const tab = ref<CreateTab>('transcript')
const title = ref('')
const occurredAt = ref('')
const filing = ref<NoteFiling>({ workspaceId: null, projectId: null })
const paste = ref('')
const file = ref<File | null>(null)
const durationSeconds = ref<number | null>(null)

const tabs = computed<PageTab<CreateTab>[]>(() => [
  { key: 'transcript', label: t('notes.create.tab.transcript') },
  { key: 'recording', label: t('notes.create.tab.recording') },
])

/** The tab picks the source; the builder then carries exactly that one. */
const source = computed<NoteDraftSource | null>(() => {
  if (tab.value === 'transcript') return { kind: 'transcript', text: paste.value }
  return file.value ? { kind: 'audio', file: file.value, durationSeconds: durationSeconds.value } : null
})

const body = computed(() => {
  const picked = source.value
  if (!picked) return null
  return buildCreateBody({ title: title.value, occurredAt: occurredAt.value, filing: filing.value, source: picked })
})

/** The picker hands back the file and the length it could read; the dialog holds both. */
function onPick(picked: File, seconds: number | null) {
  file.value = picked
  durationSeconds.value = seconds
}

function onClear() {
  file.value = null
  durationSeconds.value = null
}

/* ------------------------------------------------------------------- submit */

const busy = ref(false)
const progress = ref(0)
const failure = ref<string | null>(null)
const uploading = computed(() => busy.value && tab.value === 'recording' && file.value !== null)

/** A fresh note each time it opens; a failed submit keeps everything it typed. */
function reset() {
  tab.value = 'transcript'
  title.value = ''
  occurredAt.value = ''
  filing.value = { workspaceId: null, projectId: null }
  paste.value = ''
  file.value = null
  durationSeconds.value = null
  progress.value = 0
  failure.value = null
  busy.value = false
}
watch(open, (isOpen) => {
  if (isOpen) reset()
})

async function submit() {
  const payload = body.value
  if (!payload || busy.value) return
  busy.value = true
  failure.value = null
  try {
    const created = (await request('post', '/v1/notes', { body: payload })) as CreateNoteResponse
    if (payload.audio) {
      // The reservation answers the row and its PUT; the bytes go straight to
      // object storage and the finalize is what moves the note on. A reservation
      // with no upload or no held file is not a shape this route answers —
      // checked rather than asserted.
      const upload = created.upload
      const bytes = file.value
      if (!upload || !bytes) throw new Error(t('notes.create.noUpload'))
      await presignedPut(upload, bytes, (fraction) => (progress.value = fraction))
      await request('post', '/v1/notes/{id}/audio/finalize', { path: { id: created.note.noteId } })
    }
    await queryClient.invalidateQueries({ queryKey: ['/v1/notes'] })
    // Only now: a failed PUT must leave the file and the form usable.
    file.value = null
    durationSeconds.value = null
    open.value = false
    await router.push(`/notes/${created.note.noteId}`)
  } catch (e) {
    // A 404 asks /me again before it is believed: the switch may have been turned
    // off elsewhere, and only `/me` says whether that — not a stale id — is the
    // answer. The pages draw their switch-off state from `notesOn`, so this
    // component never has to.
    if (isApiRequestError(e) && e.status === 404) await auth.reload()
    failure.value = errorMessage(e, t)
  } finally {
    busy.value = false
    progress.value = 0
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{{ t('notes.create.title') }}</DialogTitle>
        <DialogDescription>{{ t('notes.create.description') }}</DialogDescription>
      </DialogHeader>

      <form class="space-y-4" @submit.prevent="submit">
        <div class="space-y-1.5">
          <Label for="note-create-title">{{ t('notes.create.titleLabel') }}</Label>
          <Input
            id="note-create-title"
            v-model="title"
            maxlength="300"
            required
            autocomplete="off"
            :placeholder="t('notes.create.titlePlaceholder')"
            :disabled="busy"
          />
        </div>

        <div class="space-y-1.5">
          <Label for="note-create-occurred">{{ t('notes.create.occurred') }}</Label>
          <Input id="note-create-occurred" v-model="occurredAt" type="datetime-local" :disabled="busy" />
          <p class="text-muted-foreground text-xs">{{ t('notes.create.occurredHint') }}</p>
        </div>

        <NoteFilingPicker v-if="!personalOnly" v-model="filing" id-prefix="note-create-filing" :disabled="busy" />

        <!-- The source: one strip, one panel, and the form above untouched by
             which one is open. -->
        <div class="space-y-3">
          <PageTabs v-model="tab" :tabs="tabs" :label="t('notes.create.source')" :scope="SCOPE" />
          <div :id="panelId(tab, SCOPE)" role="tabpanel" :aria-labelledby="tabId(tab, SCOPE)">
            <template v-if="tab === 'transcript'">
              <Label for="note-create-paste" class="sr-only">{{ t('notes.create.pasteLabel') }}</Label>
              <Textarea
                id="note-create-paste"
                v-model="paste"
                rows="8"
                :placeholder="t('notes.create.pastePlaceholder')"
                :disabled="busy"
              />
              <p class="text-muted-foreground mt-1.5 text-xs">{{ t('notes.create.pasteHint') }}</p>
            </template>

            <NoteUpload
              v-else
              :file="file"
              :duration-seconds="durationSeconds"
              :progress="progress"
              :uploading="uploading"
              :disabled="busy && !uploading"
              @pick="onPick"
              @clear="onClear"
            />
          </div>
        </div>

        <!-- A failure is the form's, never a toast that leaves it in the dark:
             the API's own message, and everything typed is still here. -->
        <p v-if="failure" role="alert" class="border-destructive/40 bg-destructive/5 text-destructive rounded-md border px-3 py-2 text-sm">
          {{ failure }}
        </p>

        <DialogFooter>
          <Button type="button" variant="outline" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</Button>
          <Button type="submit" :disabled="!body || busy">
            {{ busy ? t('notes.create.submitting') : t('notes.create.submit') }}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>

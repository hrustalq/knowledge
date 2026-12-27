<script setup lang="ts">
/**
 * What a person can do to one note (#1454, docs/features/88 § Changes 5–8): run
 * the audit again, file or unfile the note, retry a transcription that failed,
 * delete it. The page puts the whole group in its `#actions` slot.
 *
 * **Nothing here pre-empts an API rule.** Re-audit is disabled by the one fact
 * the page can see — a live `audit.status === 'running'` — and `notAuditable`,
 * `auditDisabled` and `auditRunning` arrive from the route as its own message.
 * Retry is offered only where it can work (`failed` at `transcribing`) and the
 * route's 409 is the backstop. File/unfile sends the coherent pair from
 * `note-create.ts`; the badge then updates from the refetched note, never from a
 * local guess.
 *
 * A write refreshes what it changed: a note that stays opens its own query again
 * (the poll then follows `running` or an in-flight status) and every library
 * read; a delete refreshes the library only — the note's own query would refetch
 * into a 404 on the page being left.
 *
 * A 404 asks `/me` again before it is believed: the person's switch may have
 * been turned off in another tab, and only `/me` answers whether that, rather
 * than a note deleted elsewhere, is what happened. Both pages already draw
 * their switch-off state from `notesOn`, so this component never has to.
 */
import { computed, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQueryClient } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { FolderInput, MoreVertical, RefreshCw, RotateCcw, Trash2 } from 'lucide-vue-next'
import type { NoteDetail } from '@knowledge/contracts'
import { request } from '@/shared/api/client'
import { errorMessage } from '@/shared/api/errors'
import { isApiRequestError } from '@/shared/api/queries'
import { useAuthStore, usePersonalOnly } from '@/stores/auth'
import { Button } from '@knowledge/ui/button'
import { confirm } from '@knowledge/ui/confirm'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@knowledge/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@knowledge/ui/dropdown-menu'
import NoteFilingPicker from './NoteFilingPicker.vue'
import { buildFilingPatch, type NoteFiling } from '../model/note-create'

const props = defineProps<{ note: NoteDetail }>()
const emit = defineEmits<{ deleted: [] }>()

const { t } = useI18n()
const queryClient = useQueryClient()
const auth = useAuthStore()
const personalOnly = usePersonalOnly()

const acting = ref(false)

/** The one fact this page can read: a pass is in flight, so the button waits. */
const auditRunning = computed(() => props.note.audit?.status === 'running')
/** Retry exists only where it can work; the API's 409 is the backstop everywhere else. */
const retryable = computed(() => props.note.status === 'failed' && props.note.stage === 'transcribing')
const current = computed<NoteFiling>(() => ({ workspaceId: props.note.workspaceId, projectId: props.note.projectId }))

/** The note's own page and every library read: a filing or an audit changes both. */
const refreshAll = () =>
  queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('/v1/notes') })
/** The library only — the note's own query would refetch into a 404 on the page being left. */
const refreshList = () =>
  queryClient.invalidateQueries({
    predicate: (q) => String(q.queryKey[0]).startsWith('/v1/notes') && q.queryKey[0] !== '/v1/notes/{id}',
  })

async function refuse(error: unknown) {
  if (isApiRequestError(error) && error.status === 404) await auth.reload()
  toast.error(errorMessage(error, t))
}

async function act(run: () => Promise<unknown>): Promise<boolean> {
  if (acting.value) return false
  acting.value = true
  try {
    await run()
    return true
  } catch (e) {
    await refuse(e)
    return false
  } finally {
    acting.value = false
  }
}

function reaudit() {
  void act(async () => {
    await request('post', '/v1/notes/{id}/re-audit', { path: { id: props.note.noteId } })
    await refreshAll()
  })
}

function retry() {
  void act(async () => {
    await request('post', '/v1/notes/{id}/retry', { path: { id: props.note.noteId } })
    await refreshAll()
  })
}

/* ---------------------------------------------------------------- filing */

const filingOpen = ref(false)
const filing = ref<NoteFiling>(current.value)
const filingError = ref<string | null>(null)
const filingSaving = ref(false)
/** What the save would send; null while the filing is unchanged, which disables it. */
const patch = computed(() => buildFilingPatch(current.value, filing.value))

function startFiling() {
  filing.value = { ...current.value }
  filingError.value = null
  // After the menu has closed and handed focus back, or the dialog loses it at once.
  void nextTick(() => (filingOpen.value = true))
}

async function saveFiling() {
  const body = patch.value
  if (!body || filingSaving.value) return
  filingSaving.value = true
  filingError.value = null
  try {
    await request('patch', '/v1/notes/{id}', { path: { id: props.note.noteId }, body })
    await refreshAll()
    filingOpen.value = false
  } catch (e) {
    // The dialog stays with the reason in it, as the create form does: a
    // `error.project.notFound` names a project that cannot be filed to.
    if (isApiRequestError(e) && e.status === 404) await auth.reload()
    filingError.value = errorMessage(e, t)
  } finally {
    filingSaving.value = false
  }
}

/* ---------------------------------------------------------------- delete */

async function remove() {
  const ok = await confirm({
    title: t('notes.actions.deleteTitle'),
    description: t('notes.actions.deleteBody', { title: props.note.title }),
    action: t('notes.actions.delete'),
    destructive: true,
  })
  if (!ok) return
  const deleted = await act(async () => {
    await request('delete', '/v1/notes/{id}', { path: { id: props.note.noteId } })
    await refreshList()
  })
  if (deleted) emit('deleted')
}
</script>

<template>
  <Button
    v-if="note.status === 'ready'"
    variant="outline"
    size="sm"
    :disabled="acting || auditRunning"
    @click="reaudit"
  >
    <RefreshCw class="size-4" :class="auditRunning ? 'motion-safe:animate-spin' : ''" aria-hidden="true" />
    {{ t('notes.actions.reaudit') }}
  </Button>
  <Button v-if="retryable" size="sm" :disabled="acting" @click="retry">
    <RotateCcw class="size-4" aria-hidden="true" />
    {{ t('notes.actions.retry') }}
  </Button>

  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <Button
        variant="ghost"
        size="icon-sm"
        class="text-muted-foreground shrink-0"
        :disabled="acting"
        :aria-label="t('notes.actions.for', { title: note.title })"
      >
        <MoreVertical class="size-4" aria-hidden="true" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" class="w-52">
      <DropdownMenuItem v-if="!personalOnly" @select="startFiling">
        <FolderInput class="size-3.5" aria-hidden="true" />{{ t('notes.actions.file') }}
      </DropdownMenuItem>
      <DropdownMenuSeparator v-if="!personalOnly" />
      <DropdownMenuItem variant="destructive" @select="remove">
        <Trash2 class="size-3.5" aria-hidden="true" />{{ t('notes.actions.delete') }}
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>

  <Dialog v-model:open="filingOpen">
    <DialogContent class="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{{ t('notes.actions.filingTitle', { title: note.title }) }}</DialogTitle>
        <DialogDescription>{{ t('notes.actions.filingBody') }}</DialogDescription>
      </DialogHeader>
      <form class="space-y-4" @submit.prevent="saveFiling">
        <NoteFilingPicker v-model="filing" id-prefix="note-file-filing" :disabled="filingSaving" />
        <p
          v-if="filingError"
          role="alert"
          class="border-destructive/40 bg-destructive/5 text-destructive rounded-md border px-3 py-2 text-sm"
        >
          {{ filingError }}
        </p>
        <DialogFooter>
          <Button type="button" variant="outline" :disabled="filingSaving" @click="filingOpen = false">
            {{ t('common.cancel') }}
          </Button>
          <Button type="submit" :disabled="!patch || filingSaving">
            {{ filingSaving ? t('common.saving') : t('notes.actions.save') }}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>

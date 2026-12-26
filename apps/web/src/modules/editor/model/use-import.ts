/**
 * The import flow's state machine: reserve → PUT → start → poll → content.
 *
 * All of it hangs off one server-owned row, which is the reason the wizard can
 * be closed and reopened: the browser holds an id, not the work. The id is
 * parked in sessionStorage so a reload, or a click on a link and a click back,
 * rejoins a parse already in flight instead of throwing away a 50 MB upload.
 */
import { computed, ref, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { confirm } from '@knowledge/ui/confirm'
import type {
  CreateImportResponse,
  DocumentCategory,
  ImportContentResponse,
  ImportJobInfo,
  ImportJobResponse,
  SubmitImportResponse,
} from '@knowledge/contracts'
import type { ComposerTranslation } from 'vue-i18n'
import { request } from '@/shared/api/client'
import { errorMessage } from '@/shared/api/errors'
import { presignedPut } from '@/shared/api/presigned-put'

/** Where the wizard is, as far as the person looking at it is concerned. */
export type ImportPhase = 'choose' | 'working' | 'review' | 'failed'

const RESUME_KEY = 'kn_import_active'
/** Fast enough that a 2-second parse still shows motion; slow enough not to hammer. */
const POLL_MS = 900
/** A parse that has said nothing for this long is treated as lost rather than pending. */
const POLL_TIMEOUT_MS = 10 * 60 * 1000

function projectKey(id: string) {
  return `${RESUME_KEY}:${id}`
}

function removeIfCurrent(key: string, id: string) {
  if (sessionStorage.getItem(key) === id) sessionStorage.removeItem(key)
}

export function useImport(workspaceId: string, projectId: string | null, explicitProject: boolean) {
  const workspaceKey = `${RESUME_KEY}:workspace:${workspaceId}`
  const { t } = useI18n()

  const job = shallowRef<ImportJobInfo | null>(null)
  const content = shallowRef<ImportContentResponse | null>(null)
  const error = ref<string | null>(null)

  /** 0..1 while the browser is uploading; null once the worker takes over. */
  const uploadProgress = ref<number | null>(null)
  const busy = ref(false)

  let poller: ReturnType<typeof setTimeout> | null = null
  let abort: AbortController | null = null

  const phase = computed<ImportPhase>(() => {
    if (error.value) return 'failed'
    if (!job.value) return 'choose'
    switch (job.value.status) {
      case 'awaiting-upload':
        return uploadProgress.value === null ? 'choose' : 'working'
      case 'queued':
      case 'running':
        return 'working'
      case 'parsed':
      case 'submitted':
        return content.value ? 'review' : 'working'
      case 'failed':
        return 'failed'
      default:
        return 'choose'
    }
  })

  /**
   * What the ring says. The upload half is measured, the parse half is not —
   * so the parse half reports null rather than a number the client invented.
   */
  const progress = computed<number | null>(() => {
    if (uploadProgress.value !== null) return uploadProgress.value
    return job.value?.progress ?? null
  })

  const stage = computed<string>(() => {
    if (uploadProgress.value !== null) return t('upload.uploadingFile', { name: job.value?.sourceFilename ?? t('upload.file') })
    return job.value?.stage ?? t('upload.waitingForWorker')
  })

  async function begin(
    file: File,
    destination: { projectId: string; category: DocumentCategory; parentId?: string },
  ): Promise<string | undefined> {
    reset()
    busy.value = true
    const controller = new AbortController()
    abort = controller

    try {
      // The destination can differ from the project that opened the wizard.
      // Keep its existing job reachable until a replacement actually starts.
      const replacing = sessionStorage.getItem(projectKey(destination.projectId))
      if (replacing) {
        const accepted = await confirm({
          title: t('import.replaceTitle'),
          description: t('import.replaceHint'),
          action: t('import.replaceAction'),
          destructive: true,
        })
        if (!accepted || controller.signal.aborted) return
      }
      uploadProgress.value = 0
      const created = (await request('post', '/v1/imports', {
        body: {
          workspaceId,
          projectId: destination.projectId,
          filename: file.name,
          contentType: file.type || 'application/octet-stream',
          sizeBytes: file.size,
          category: destination.category,
          ...(destination.parentId ? { parentId: destination.parentId } : {}),
        },
        signal: controller.signal,
      })) as CreateImportResponse

      if (controller.signal.aborted) return
      job.value = created.import
      // For a first job, retain the ID even if the start reply is lost.
      if (!replacing) remember(created.import)

      await presignedPut(created.upload, file, (f) => (uploadProgress.value = f), controller.signal)

      // The browser's part is done; from here the ring belongs to the worker.
      uploadProgress.value = null
      const started = (await request('post', '/v1/imports/{id}/start', {
        path: { id: created.import.importId },
      })) as ImportJobResponse
      if (controller.signal.aborted) return
      job.value = started.import
      if (replacing) remember(started.import)
      poll()
      return started.import.projectId
    } catch (e) {
      uploadProgress.value = null
      fail(e)
    } finally {
      busy.value = false
    }
  }

  /** Re-attach to a job left running by an earlier visit. */
  async function resume(): Promise<boolean> {
    const key = projectId ? projectKey(projectId) : workspaceKey
    const saved = sessionStorage.getItem(key)
    // A setup handoff may rejoin its own job, never a shared one.
    const id = saved ?? (explicitProject ? null : sessionStorage.getItem(RESUME_KEY))
    if (!id) return false
    const controller = new AbortController()
    abort = controller
    try {
      const res = (await request('get', '/v1/imports/{id}', { path: { id }, signal: controller.signal })) as ImportJobResponse
      if (controller.signal.aborted || res.import.workspaceId !== workspaceId) return false
      if (res.import.status === 'submitted') {
        forget(res.import)
        return false
      }
      if (projectId && res.import.projectId !== projectId) {
        // Earlier builds could park B's job under the opening project A.
        if (saved) {
          const actual = projectKey(res.import.projectId)
          if (!sessionStorage.getItem(actual)) sessionStorage.setItem(actual, id)
          removeIfCurrent(key, id)
        }
        return false
      }
      if (!saved) {
        // Adopt a shared job only after verifying the destination.
        sessionStorage.setItem(key, id)
        if (projectId) removeIfCurrent(RESUME_KEY, id)
      }
      job.value = res.import
      if (res.import.status === 'parsed') await loadContent()
      else if (res.import.status === 'failed') error.value = res.import.error ?? 'The import failed.'
      else poll()
      return true
    } catch {
      if (controller.signal.aborted) return false
      // A stale id (discarded, or from another workspace) is not worth a
      // message — the wizard simply opens at step one.
      if (saved) removeIfCurrent(key, id)
      return false
    }
  }

  async function submit(input: {
    title: string
    markdown: string
    projectId?: string
    category?: DocumentCategory
    parentId?: string | null
    templateRef?: string
  }): Promise<SubmitImportResponse | null> {
    const current = job.value
    if (!current) return null
    busy.value = true
    error.value = null
    try {
      const res = (await request('post', '/v1/imports/{id}/submit', {
        path: { id: current.importId },
        body: input,
      })) as SubmitImportResponse
      forget(current)
      return res
    } catch (e) {
      error.value = messageOf(e, t)
      return null
    } finally {
      busy.value = false
    }
  }

  /** Abandoning at the review step is normal — clean the staged files up. */
  async function discard(): Promise<void> {
    const current = job.value
    stop()
    if (current) {
      forget(current)
      await request('delete', '/v1/imports/{id}', { path: { id: current.importId } }).catch(() => undefined)
    }
    reset()
  }

  /** Give up on the current attempt without touching the server row. */
  function reset(): void {
    stop()
    job.value = null
    content.value = null
    error.value = null
    uploadProgress.value = null
  }

  function stop(): void {
    if (poller) clearTimeout(poller)
    poller = null
    abort?.abort()
    abort = null
  }

  function poll(): void {
    const id = job.value?.importId
    if (!id) return
    const controller = new AbortController()
    abort = controller
    const deadline = Date.now() + POLL_TIMEOUT_MS

    const tick = async () => {
      try {
        const res = (await request('get', '/v1/imports/{id}', { path: { id }, signal: controller.signal })) as ImportJobResponse
        if (controller.signal.aborted) return
        job.value = res.import
        if (res.import.status === 'parsed') {
          await loadContent()
          return
        }
        if (res.import.status === 'failed') {
          error.value = res.import.error ?? 'The import failed.'
          return
        }
        if (Date.now() > deadline) {
          error.value = 'This import has been running for a very long time. Try again, or import a smaller file.'
          return
        }
        poller = setTimeout(tick, POLL_MS)
      } catch (e) {
        fail(e)
      }
    }
    poller = setTimeout(tick, POLL_MS)
  }

  async function loadContent(): Promise<void> {
    const id = job.value?.importId
    if (!id) return
    content.value = (await request('get', '/v1/imports/{id}/content', {
      path: { id },
    })) as ImportContentResponse
  }

  function fail(e: unknown): void {
    error.value = messageOf(e, t)
  }

  function remember(current: ImportJobInfo) {
    sessionStorage.setItem(projectKey(current.projectId), current.importId)
    if (!projectId) sessionStorage.setItem(workspaceKey, current.importId)
  }

  function forget(current: ImportJobInfo) {
    removeIfCurrent(projectKey(current.projectId), current.importId)
    removeIfCurrent(workspaceKey, current.importId)
    removeIfCurrent(RESUME_KEY, current.importId)
  }

  return {
    job,
    content,
    error,
    phase,
    progress,
    stage,
    busy,
    begin,
    resume,
    submit,
    discard,
    reset,
    stop,
  }
}

function messageOf(e: unknown, t: ComposerTranslation): string {
  if (e instanceof DOMException && e.name === 'AbortError') return t('import.uploadCancelled')
  // Through the shared mapper: submitting a large parsed document is the failure
  // this wizard hits most, and reading `.message` directly showed the raw body
  // rather than the envelope's translated "too large".
  const message = errorMessage(e, t)
  return message && message !== 'Request failed' ? message : t('import.somethingWentWrong')
}

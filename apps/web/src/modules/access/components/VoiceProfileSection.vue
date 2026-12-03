<script setup lang="ts">
/**
 * Your voice profile in this workspace (#1403, docs/features/89 § Consent):
 * the versioned consent text, one 30–60 s recording or upload, and the two ways
 * out — withdraw keeps the revoked row as the consent record, delete removes
 * the row and the signature.
 *
 * It renders **nothing** when the GET answers 404: either gate off means the
 * feature is not offered here, not that something failed. Any other failure is
 * a retry line, because a biometric switch that silently disappears reads as
 * "I enrolled and it is gone".
 *
 * The sample lives for one request. Recording stops every track in its cleanup
 * path and on unmount, the `File` is handed to the POST and dropped, and no
 * object URL, storage entry or reference outlives the answer — the acceptance's
 * "never keeps it locally". The browser cannot read an arbitrary file's
 * duration, so the upload path has no client-side bounds; the server's 422 is
 * that refusal and its reason is rendered inline, never as a toast.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { Mic, Trash2, Upload } from 'lucide-vue-next'
import type { VoiceProfileResponse } from '@knowledge/contracts'
import { apiQueryOptions } from '@/shared/api/queries'
import { errorMessage, errorReason } from '@/shared/api/errors'
import { getWorkspaceId } from '@/shared/api/api'
import { formatDateTime } from '@/shared/utils/format'
import { Button } from '@knowledge/ui/button'
import { Checkbox } from '@knowledge/ui/checkbox'
import { confirm } from '@knowledge/ui/confirm'
import {
  VOICE_MAX_SECONDS,
  consentParagraphs,
  isNotOffered,
  isVoiceRefusal,
  takeBounds,
  voiceEnrolled,
  voiceReasonKey,
  voiceStateOf,
  voiceWithdrawn,
} from '../model/voice'
import { enrollVoice, revokeVoice } from '../model/voice-api'
import { codeSpans } from '../model/code-spans'

const { t } = useI18n()
const workspaceId = getWorkspaceId()

// A 404 is the feature being off here, so it must not be retried three times
// before the section can hide itself.
const options = apiQueryOptions('/v1/me/voice-profile', { query: { workspaceId } })
const query = useQuery({ ...options, retry: false })
const profile = computed(() => voiceStateOf(query.data.value as VoiceProfileResponse | undefined))

const loadFailed = computed(() => query.isError.value && !isNotOffered(query.error.value))
const offered = computed(() => profile.value !== undefined || loadFailed.value)
const paragraphs = computed(() => consentParagraphs(profile.value ? t('profileSettings.voice.consent.text') : ''))

const stateLine = computed(() => {
  const p = profile.value
  if (!p) return ''
  if (voiceEnrolled(p)) return t('profileSettings.voice.enrolled', { date: p.consentedAt ? formatDateTime(p.consentedAt) : '' })
  if (voiceWithdrawn(p)) return t('profileSettings.voice.withdrawn', { date: p.revokedAt ? formatDateTime(p.revokedAt) : '' })
  return t('profileSettings.voice.notEnrolled')
})

// --- the form: consent first, then one 30–60 s sample -------------------

const agree = ref(false)
const formOpen = ref(false)
const busy = ref(false)
const refusal = ref<string | null>(null)

// An unenrolled or withdrawn person sees the flow at once; an enrolled one asks
// for it, and gets the text again — consent is not inherited by a re-enroll.
watch(
  profile,
  (p) => {
    if (p && !p.enrolled) formOpen.value = true
  },
  { immediate: true },
)

function refusalLine(error: unknown): string {
  const reason = errorReason(error)
  return isVoiceRefusal(reason)
    ? t(voiceReasonKey(reason))
    : t('profileSettings.voice.failed', { error: errorMessage(error, t) })
}

async function reload() {
  await query.refetch()
}

async function submit(file: File) {
  const state = profile.value
  // The checkbox is the consent: a file that reaches here without it is not a submission.
  if (!state || busy.value || !agree.value) return
  busy.value = true
  refusal.value = null
  try {
    // The row is the answer: reload rather than merge what was sent.
    await enrollVoice(workspaceId, file, state.consentVersion)
    formOpen.value = false
    agree.value = false
    toast.success(t('profileSettings.voice.saved'))
    await reload()
  } catch (e) {
    refusal.value = refusalLine(e)
  } finally {
    busy.value = false
  }
}

async function withdraw() {
  if (busy.value) return
  const ok = await confirm({
    title: t('profileSettings.voice.withdrawTitle'),
    description: t('profileSettings.voice.withdrawBody'),
    action: t('profileSettings.voice.withdraw'),
  })
  if (!ok) return
  busy.value = true
  refusal.value = null
  try {
    await revokeVoice(workspaceId, 'withdraw')
    toast.success(t('profileSettings.voice.withdrawnToast'))
    await reload()
  } catch (e) {
    toast.error(errorMessage(e, t))
  } finally {
    busy.value = false
  }
}

async function remove() {
  if (busy.value) return
  const ok = await confirm({
    title: t('profileSettings.voice.deleteTitle'),
    description: t('profileSettings.voice.deleteBody'),
    action: t('profileSettings.voice.delete'),
    destructive: true,
  })
  if (!ok) return
  busy.value = true
  refusal.value = null
  try {
    await revokeVoice(workspaceId, 'delete')
    toast.success(t('profileSettings.voice.deleted'))
    await reload()
  } catch (e) {
    toast.error(errorMessage(e, t))
  } finally {
    busy.value = false
  }
}

// --- recording -----------------------------------------------------------

const fileInput = ref<HTMLInputElement | null>(null)
const recording = ref(false)
/** True between the click and a running recorder: the permission prompt's window, when a second click would leak a stream. */
const starting = ref(false)
const elapsed = ref(0)
const bounds = computed(() => takeBounds(elapsed.value))

let recorder: MediaRecorder | null = null
let stream: MediaStream | null = null
let ticker: number | null = null
let startedAt = 0
let disposed = false

/** Stop every track and forget the take: the two paths out of a recording both end here. */
function release() {
  if (ticker !== null) {
    window.clearInterval(ticker)
    ticker = null
  }
  stream?.getTracks().forEach((track) => track.stop())
  stream = null
  recorder = null
  recording.value = false
}

async function startRecording() {
  // `starting` closes the window between the click and `recording`: without it a second click during the
  // permission prompt opens a second stream, and the first one's recorder and ticker are overwritten and leaked.
  if (!agree.value || busy.value || recording.value || starting.value) return
  starting.value = true
  refusal.value = null
  try {
    let opened: MediaStream
    try {
      opened = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (e) {
      refusal.value = t('profileSettings.voice.failed', { error: (e as Error).message })
      return
    }
    // The person can leave while the permission prompt is up: stop what arrived rather than record a page nobody sees.
    if (disposed) {
      opened.getTracks().forEach((track) => track.stop())
      return
    }
    stream = opened
    const chunks: BlobPart[] = []
    try {
      // The browser's supported type, never a hard-coded one: Safari records mp4.
      recorder = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' })
        : new MediaRecorder(stream)
    } catch (e) {
      release()
      refusal.value = t('profileSettings.voice.failed', { error: (e as Error).message })
      return
    }
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data)
    }
    recorder.onstop = () => {
      const type = recorder?.mimeType || 'audio/webm'
      const file = new File(chunks, 'voice-sample.webm', { type })
      // Under 30 s there is nothing to send; unmounting mid-take sends nothing either.
      const send = bounds.value.canStop && !disposed
      release()
      if (send) void submit(file)
    }
    recorder.start()
    recording.value = true
    startedAt = Date.now()
    elapsed.value = 0
    ticker = window.setInterval(() => {
      // Wall clock, not a count of ticks: a throttled tab must not stretch a take.
      elapsed.value = Math.floor((Date.now() - startedAt) / 1000)
      if (elapsed.value >= VOICE_MAX_SECONDS) stopTake()
    }, 250)
  } finally {
    starting.value = false
  }
}

function stopTake() {
  if (recorder && recorder.state !== 'inactive') recorder.stop()
  else release()
}

function pickFile() {
  fileInput.value?.click()
}

async function onFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  // Clearing it lets the same file be picked again after a refusal.
  input.value = ''
  if (file) await submit(file)
}

onBeforeUnmount(() => {
  disposed = true
  stopTake()
})
</script>

<template>
  <section v-if="offered" aria-labelledby="voice-profile-heading" class="min-w-0 rounded-xl border bg-card">
    <h2 id="voice-profile-heading" class="border-b px-5 py-3.5 font-display text-base font-semibold tracking-tight">
      {{ t('profileSettings.voice.title') }}
    </h2>

    <div class="px-5 py-4">
      <p class="kn-measure text-xs text-muted-foreground">{{ t('profileSettings.voice.hint') }}</p>

      <p v-if="loadFailed" class="mt-3 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        {{ t('profileSettings.voice.loadFailed') }}
        <Button size="sm" variant="outline" :disabled="query.isFetching.value" @click="query.refetch()">
          {{ t('profileSettings.voice.retry') }}
        </Button>
      </p>

      <template v-else-if="profile">
        <p class="mt-3 text-sm font-medium">{{ stateLine }}</p>
        <p v-if="voiceEnrolled(profile)" class="text-xs text-muted-foreground">
          {{ t('profileSettings.voice.samples', { count: profile.sampleCount }, profile.sampleCount) }}
        </p>

        <div v-if="formOpen" class="mt-4 space-y-3 border-t pt-4">
          <div class="kn-measure space-y-2 text-sm">
            <p v-for="(paragraph, i) in paragraphs" :key="i">
              <strong v-if="paragraph.lead" class="font-semibold">{{ paragraph.lead }}</strong>
              <template v-for="(span, j) in codeSpans(paragraph.body)" :key="j">
                <code v-if="span.code" class="rounded bg-muted px-1 py-0.5 font-mono text-ui">{{ span.text }}</code>
                <template v-else>{{ span.text }}</template>
              </template>
            </p>
          </div>
          <p class="text-xs text-muted-foreground">
            {{ t('profileSettings.voice.consent.version', { version: profile.consentVersion }) }}
          </p>

          <label class="flex items-start gap-2.5">
            <Checkbox
              :model-value="agree"
              :disabled="busy || recording || starting"
              class="mt-0.5"
              @update:model-value="(v) => (agree = v === true)"
            />
            <span class="text-sm">{{ t('profileSettings.voice.consent.agree') }}</span>
          </label>

          <h3 class="text-sm font-medium">{{ t('profileSettings.voice.enroll') }}</h3>
          <div class="flex flex-wrap items-center gap-2">
            <Button size="sm" :disabled="!agree || busy || recording || starting" @click="startRecording">
              <Mic class="size-3.5" aria-hidden="true" />
              {{ t('profileSettings.voice.record.start') }}
            </Button>
            <Button size="sm" variant="outline" :disabled="!agree || busy || recording || starting" @click="pickFile">
              <Upload class="size-3.5" aria-hidden="true" />
              {{ t('profileSettings.voice.upload') }}
            </Button>
            <input ref="fileInput" type="file" accept="audio/*" class="sr-only" tabindex="-1" @change="onFile" />
          </div>

          <p v-if="recording" class="flex flex-wrap items-center gap-2 text-sm">
            <span aria-live="polite">{{ t('profileSettings.voice.record.elapsed', { seconds: elapsed }) }}</span>
            <Button size="sm" variant="outline" :disabled="!bounds.canStop" @click="stopTake()">
              {{ t('profileSettings.voice.record.stop') }}
            </Button>
          </p>
          <p class="kn-measure text-xs text-muted-foreground">{{ t('profileSettings.voice.record.hint') }}</p>
          <p class="kn-measure text-xs text-muted-foreground">{{ t('profileSettings.voice.uploadHint') }}</p>
        </div>

        <p v-if="refusal" class="mt-3 text-sm text-destructive" role="alert">{{ refusal }}</p>

        <div v-if="voiceEnrolled(profile) || voiceWithdrawn(profile)" class="mt-4 flex flex-wrap gap-2 border-t pt-4">
          <!-- A take in flight owns the profile: withdrawing or deleting under it would leave the
               recorder posting an enrollment for a row that no longer exists. -->
          <Button v-if="voiceEnrolled(profile) && !formOpen" size="sm" variant="outline" :disabled="busy || recording || starting" @click="formOpen = true">
            {{ t('profileSettings.voice.reEnroll') }}
          </Button>
          <Button v-if="voiceEnrolled(profile)" size="sm" variant="outline" :disabled="busy || recording || starting" @click="withdraw">
            {{ t('profileSettings.voice.withdraw') }}
          </Button>
          <Button size="sm" variant="outline" :disabled="busy || recording || starting" class="text-destructive" @click="remove">
            <Trash2 class="size-3.5" aria-hidden="true" />
            {{ t('profileSettings.voice.delete') }}
          </Button>
        </div>
      </template>
    </div>
  </section>
</template>

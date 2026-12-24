<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  SKILL_MANUAL_IMPORT_FORMS, type SkillImportStatusResponse, type SkillInstallationDetail, type SkillManualImportForm,
  type SkillTargetInput, type SkillTaskRole,
} from '@knowledge/contracts'
import { Upload } from 'lucide-vue-next'
import { Input } from '@knowledge/ui/input'
import { Label } from '@knowledge/ui/label'
import { Textarea } from '@knowledge/ui/textarea'
import { SelectItem } from '@knowledge/ui/select'
import SkillSelect from './SkillSelect.vue'
import { Button } from '@knowledge/ui/button'
import { api, isApiRequestError } from '@/shared/api/queries'
import { presignedPut, UploadError } from '@/shared/api/presigned-put'
import { getWorkspaceId } from '@/shared/api/api'
import { plain } from '../lib/skill-management'
import SkillPurposes from './SkillPurposes.vue'
import SkillFolderPicker from './SkillFolderPicker.vue'
import SkillImportPreview from './SkillImportPreview.vue'

const props = defineProps<{ target: SkillTargetInput; replacement?: SkillInstallationDetail }>()
const emit = defineEmits<{
  staged: [selection: { installationId: string; versionId: string; digest: string }]
  unavailable: []
}>()
const { t } = useI18n()
const workspaceId = getWorkspaceId()
const controller = new AbortController()
const { signal } = controller
onUnmounted(() => controller.abort())
const update = props.replacement
const origin = update?.versions?.find(v => v.versionId === update.activeVersionId)?.provenance
const roles = ref<SkillTaskRole[]>([...(update?.taskRoles ?? [])])
const sources = ['github', 'skills-sh', 'skills-hub', 'manual'] as const
const source = ref<typeof sources[number]>(origin && origin.source !== 'bundled' ? origin.source : 'github')
const locator = ref(origin?.locator ? plain(origin.locator) : '')
const revision = ref('')
const path = ref(origin?.source === 'github' && origin.root ? plain(origin.root) : '')
const skill = ref('')
const form = ref<SkillManualImportForm>('text')
const text = ref('')
const files = shallowRef<File[]>([])
const upload = useTemplateRef('upload')
const job = shallowRef<SkillImportStatusResponse>()
const configuring = computed(() => !job.value || (source.value === 'github' && job.value.status === 'choices'))
const discovering = ref(false)
const retry = ref(0)
const busy = ref(false)
const error = ref('')
const heading = useTemplateRef('heading')
const repository = /^(?:https:\/\/(?:www\.)?github\.com\/)?[\w.-]+\/[\w.-]+(?:\/(?:tree|blob)\/[^\s?#]+)?\/?(?:[?#].*)?$/i
const valid = computed(() => {
  if (!roles.value.length) return false
  if (source.value === 'github') return repository.test(locator.value)
  if (source.value === 'manual') return form.value === 'text' ? !!text.value.trim() : files.value.length > 0
  return !!locator.value && (source.value !== 'skills-sh' || locator.value.startsWith('https://') || !!skill.value)
})

watch([form, source], () => {
  locator.value = revision.value = path.value = skill.value = text.value = error.value = ''
  files.value = []
  job.value = undefined
})
watch(configuring, () => heading.value?.focus(), { flush: 'post' })

// Wait for a complete locator and the required purpose. Search and role edits
// that keep the form valid reuse the same pinned listing.
watch([source, locator, revision, path, valid, retry], (_, __, onCleanup) => {
  if (source.value !== 'github') return
  job.value = undefined
  error.value = ''
  if (!valid.value) return
  const lookup = new AbortController()
  discovering.value = true
  const timer = setTimeout(() => {
    void run(() => reserve(lookup.signal), lookup.signal)
  }, 800)
  onCleanup(() => {
    clearTimeout(timer)
    lookup.abort()
    discovering.value = false
  })
})

function pick(event: Event) {
  files.value = Array.from((event.target as HTMLInputElement).files ?? [])
}

async function reserve(signal = controller.signal) {
  const common = { workspaceId, target: props.target, taskRoles: [...roles.value] }
  if (source.value !== 'manual') {
    return api.post('/v1/skills/imports/preview', { signal, body: {
      ...common, source: source.value, locator: locator.value,
      ref: revision.value || undefined, path: path.value || undefined, skill: locator.value.startsWith('https://') ? undefined : skill.value || undefined,
    } })
  }
  const byPath = new Map(files.value.map(file => [file.webkitRelativePath || file.name, file]))
  const content = form.value === 'text' ? { text: text.value } : {
    files: Array.from(byPath, ([path, file]) => ({ path, sizeBytes: file.size })),
  }
  const result = await api.post('/v1/skills/imports/manual', { signal, body: { ...common, form: form.value, ...content } })
  for (const upload of result.uploads) {
    signal.throwIfAborted()
    const file = byPath.get(upload.path)
    if (!file) throw new Error()
    await presignedPut(upload, file, undefined, signal)
    byPath.delete(upload.path)
  }
  if (byPath.size) throw new Error()
  return api.post('/v1/skills/imports/{importId}/preview', { signal, path: { importId: result.importId }, body: { workspaceId } })
}

function status(importId: string, signal = controller.signal) {
  return api.get('/v1/skills/imports/{importId}', { signal, path: { importId }, query: { workspaceId } })
}

let stageBody: { workspaceId: string; taskRoles: SkillTaskRole[]; digest: string; idempotencyKey: string; updateInstallationId?: string } | undefined
async function stage() {
  const current = job.value!
  const { importId } = current
  if (stageBody) {
    // A lost response may already have committed. Never replay a changed selection.
    const latest = await status(importId)
    if (latest.status === 'staged') return latest
    if (latest.status !== 'ready' || latest.preview?.digest !== stageBody.digest) {
      return { ...latest, status: 'failed' as const }
    }
  } else {
    stageBody = { workspaceId, updateInstallationId: update?.installationId, taskRoles: [...roles.value], digest: current.preview!.digest, idempotencyKey: crypto.randomUUID() }
  }
  return api.post('/v1/skills/imports/{importId}/stage', { signal, path: { importId }, body: stageBody })
}

function select(root: string) {
  return run(() => api.post('/v1/skills/imports/{importId}/select', {
    signal, path: { importId: job.value!.importId }, body: { workspaceId, root },
  }))
}

function failure(e: unknown) {
  if (e instanceof UploadError) return 'upload'
  if (!isApiRequestError(e)) return 'failed'
  if ([401, 403, 404].includes(e.status)) emit('unavailable')
  if (e.status === 429) return 'quota'
  if (e.status === 410) return 'expired'
  if (e.status === 409) return 'conflict'
  if (e.status === 400 && source.value === 'manual') return form.value === 'zip' ? 'archive' : 'missing'
  return 'failed'
}

function previewError(code: string | null) {
  if (code === 'missing-skill-md') return source.value === 'github' ? 'folder' : 'missing'
  if (code === 'too-many-candidates') return source.value === 'github' ? 'folders' : 'collection'
  if (code === 'rate-limited') return 'rate'
  if (code === 'tree-truncated' || code === 'too-many-entries') return 'tree'
  if (code === 'source-unavailable') return 'unavailable'
  if (code?.startsWith('invalid-') && code !== 'invalid-source') return 'missing'
  return 'failed'
}

async function run(request: () => Promise<SkillImportStatusResponse>, lookup?: AbortSignal) {
  if (busy.value) return
  const pending = lookup ?? signal
  if (!lookup) busy.value = true
  error.value = ''
  try {
    let result = await request()
    while (result.status === 'queued' || result.status === 'selected') {
      pending.throwIfAborted()
      if (!lookup) job.value = result
      await new Promise(resolve => setTimeout(resolve, 1200))
      pending.throwIfAborted()
      result = await status(result.importId, pending)
    }
    pending.throwIfAborted()
    if (!lookup || result.status === 'choices') job.value = result
    if (result.status === 'failed') error.value = previewError(result.errorCode)
    if (result.status === 'staged') {
      const { installationId, versionId } = result
      if (!installationId || !versionId || !stageBody || (update && update.installationId !== installationId)) throw new Error()
      emit('staged', { installationId, versionId, digest: stageBody.digest })
    }
  } catch (e) {
    if (!pending.aborted) error.value = failure(e)
  } finally {
    if (!lookup) busy.value = false
    else if (!lookup.aborted) discovering.value = false
  }
}

function edit() {
  stageBody = undefined
  job.value = undefined
  error.value = ''
  files.value = []
}
</script>

<template>
  <div class="space-y-4 [overflow-wrap:anywhere]">
    <h2 ref="heading" tabindex="-1" class="w-fit rounded-sm text-sm font-semibold focus-visible:ring-3 focus-visible:ring-ring">
      {{ t(configuring ? 'skillInstall.setup' : 'skillInstall.preview') }}
    </h2>
    <p v-if="update">{{ t('skillManage.replacing', { name: update.name }) }}</p>
    <form v-if="configuring" @submit.prevent="valid && source !== 'github' && run(reserve)">
      <fieldset :disabled="busy" class="min-w-0 space-y-4">
        <p v-if="update">{{ roles.map(role => t(`skillLibrary.role.${role}`)).join(' · ') }}</p>
        <SkillPurposes v-else v-model="roles" />
        <div class="grid gap-4 @lg:grid-cols-2">
          <SkillSelect v-model="source" :label="t('skillLibrary.field.source')" :disabled="busy">
            <SelectItem v-for="s in sources" :key="s" :value="s">{{ t(`skillLibrary.source.${s}`) }}</SelectItem>
          </SkillSelect>
          <template v-if="source === 'manual'">
            <SkillSelect v-model="form" :label="t('skillInstall.method')" :disabled="busy">
              <SelectItem v-for="f in SKILL_MANUAL_IMPORT_FORMS" :key="f" :value="f">{{ t(`skillInstall.form.${f}`) }}</SelectItem>
            </SkillSelect>
            <Label v-if="form === 'text'" class="grid min-w-0 gap-1.5 text-ui @lg:col-span-2">
              {{ t('skillInstall.form.text') }}
              <Textarea v-model="text" class="min-h-40 font-mono" spellcheck="false" required />
            </Label>
            <div v-else class="flex min-w-0 flex-wrap items-center gap-2 @lg:col-span-2">
              <input ref="upload" :key="form" hidden type="file" :webkitdirectory="form === 'folder' ? '' : undefined"
                :accept="form === 'folder' ? undefined : form === 'zip' ? '.zip' : '.md'" @change="pick" />
              <Button type="button" variant="outline" @click="upload?.click()">
                <Upload aria-hidden="true" />{{ t(`skillInstall.form.${form}`) }}
              </Button>
              <span v-if="files.length" role="status" class="text-ui text-muted-foreground">
                {{ form === 'folder' ? t('skillInstall.filesPicked', { count: files.length }) : files[0]?.name }}
              </span>
            </div>
          </template>
          <template v-else>
            <Label class="grid min-w-0 gap-1.5 text-ui">{{ t(`skillInstall.locator.${source}`) }}
              <Input v-model.trim="locator" required maxlength="2048" autocomplete="off" />
            </Label>
            <template v-if="source === 'github'">
              <Label class="grid min-w-0 gap-1.5 text-ui">{{ t('skillInstall.ref') }}<Input v-model.trim="revision" maxlength="255" /></Label>
              <Label class="grid min-w-0 gap-1.5 text-ui">{{ t('skillInstall.path') }}<Input v-model.trim="path" maxlength="255" /></Label>
            </template>
            <Label v-if="source === 'skills-sh' && !locator.startsWith('https://')" class="grid min-w-0 gap-1.5 text-ui">
              {{ t('skillInstall.skill') }}
              <Input v-model.trim="skill" required maxlength="100" />
            </Label>
          </template>
        </div>
        <template v-if="source === 'github'">
          <p v-if="discovering" role="status">{{ t('skillInstall.discovering') }}</p>
          <p v-else-if="!valid" class="text-ui text-muted-foreground">{{ t('skillInstall.discoverHint') }}</p>
          <Button v-if="valid && !job && !discovering" type="button" variant="outline" @click="retry++">
            {{ t('skillInstall.loadFolders') }}
          </Button>
        </template>
        <Button v-else type="submit" :disabled="!valid || busy">{{ t('skillInstall.preview') }}</Button>
      </fieldset>
    </form>
    <p v-else>{{ roles.map(role => t(`skillLibrary.role.${role}`)).join(' · ') }}</p>
    <SkillFolderPicker v-if="job?.status === 'choices'" :job="job" :busy="busy" @select="select" />
    <template v-if="job && !configuring">
      <template v-if="job.status === 'ready' && job.preview">
        <SkillImportPreview :preview="job.preview" />
        <p class="kn-measure">{{ t('skillInstall.disclosure') }}</p>
      </template>
      <div class="flex flex-wrap gap-2">
        <Button v-if="job.status === 'ready' && job.preview && !['conflict', 'expired'].includes(error)" :disabled="busy" @click="run(stage)">
          {{ t(error ? 'skillInstall.retryStage' : 'skillInstall.stage') }}
        </Button>
        <Button v-if="!busy" variant="outline" @click="edit">{{ t('skillInstall.edit') }}</Button>
      </div>
    </template>
    <p v-if="busy" role="status">{{ t(stageBody ? 'skillInstall.staging' : 'skillInstall.loading') }}</p>
    <p v-if="error" role="alert">{{ t(`skillInstall.error.${error}`) }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { ArrowLeft, Check, Copy, FileText, Info, Package, TriangleAlert, WrapText } from 'lucide-vue-next'
import type { SkillInstallationSummary, SkillTaskRole } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { nativeEl } from '@knowledge/ui/cn'
import { DialogContent, DialogDescription, DialogTitle } from '@knowledge/ui/dialog'
import { apiQueryOptions, isApiRequestError } from '@/shared/api/queries'
import { useCopy } from '@/shared/composables/use-copy'
import { formatBytes, formatDateTime } from '@/shared/utils/format'

import { plain, privateRead } from '../lib/skill-management'
import ScriptAccess from './ScriptAccess.vue'
import SkillFileTree from './SkillFileTree.vue'

const SkillSource = defineAsyncComponent(() => import('./SkillSource.vue'))

const props = defineProps<{
  scope: string
  entry: SkillInstallationSummary
  query: { workspaceId: string; projectId?: string; taskRole?: SkillTaskRole }
}>()
const emit = defineEmits<{ unavailable: []; changed: [] }>()
const { t } = useI18n()
const { installationId, activeVersionId, activatedAt } = props.entry
const index = ref<number>()
const projectId = props.entry.target.kind === 'project' ? props.entry.target.projectId : undefined
// Keep private content only while the dialog is open. The parent clears the selection
// and revalidates the roster on focus and permission changes.
const detail = useQuery({
  ...apiQueryOptions('/v1/skills/installations/{installationId}', { path: { installationId }, query: { ...props.query, expand: 'files' } }),
  ...privateRead,
})
const data = detail.data
const preview = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/skills/installations/{installationId}/files/{index}', {
    path: { installationId, index: index.value ?? 0 },
    query: { ...props.query, projectId, activeVersionId: activeVersionId!, activatedAt: activatedAt ?? undefined },
  }),
  ...privateRead,
  enabled: index.value !== undefined && !!activeVersionId,
})))
const file = preview.data
watch([data, detail.error, preview.error], ([current, ...errors]) => {
  if (current && (current.activeVersionId !== activeVersionId || current.activatedAt !== activatedAt || current.activeDigest !== props.entry.activeDigest)) emit('unavailable')
  if (errors.some(e => isApiRequestError(e) && [401, 403, 404, 409].includes(e.status))) emit('unavailable')
}, { immediate: true })

const metadata = computed(() => {
  const origin = data.value?.provenance
  return {
    source: origin ? t(`skillLibrary.source.${origin.source}`) : null,
    locator: origin?.locator && plain(origin.locator),
    root: origin?.root && plain(origin.root),
    revision: origin?.revision && plain(origin.revision),
    fetched: origin?.fetchedAt && formatDateTime(origin.fetchedAt),
    version: activeVersionId,
    license: data.value?.license || t('skillLibrary.unspecified'),
    compatibility: data.value?.compatibility || t('skillLibrary.unspecified'),
  }
})
const warnings = computed(() => {
  const files = data.value?.files ?? []
  const messages = []
  if (files.some(f => f.executable || f.kind === 'script')) messages.push(t('skillLibrary.scripts'))
  if (files.some(f => f.kind === 'agent-config')) messages.push(t('skillLibrary.config'))
  if (data.value?.declaresTools) messages.push(t('skillLibrary.tools'))
  return messages
})

const selected = computed(() => index.value === undefined ? undefined : data.value?.files?.[index.value])
const text = computed(() => file.value?.text == null ? null : plain(file.value.text))
const wrap = ref(true)
const { state, copy } = useCopy()
const explorer = ref<HTMLElement>()
const back = ref<InstanceType<typeof Button>>()
async function select(next?: number) {
  const previous = explorer.value?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
  index.value = next
  state.value = 'idle'
  await nextTick()
  // On small screens the selected file replaces the explorer.
  if (next !== undefined) nativeEl(back.value)?.focus()
  else (previous ?? explorer.value?.querySelector('button'))?.focus()
}
</script>

<template>
  <DialogContent class="top-0 left-0 h-dvh max-h-none w-screen max-w-none translate-x-0 translate-y-0 grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden rounded-none border-0 p-0 text-ui shadow-none">
    <header class="flex min-h-15 min-w-0 items-center gap-3 border-b bg-background py-2 pr-14 pl-4">
      <Package aria-hidden="true" class="size-5 shrink-0 text-muted-foreground" />
      <div class="min-w-0">
        <DialogTitle class="truncate" :title="entry.name">{{ entry.name }}</DialogTitle>
        <DialogDescription class="truncate text-xs" :title="scope">{{ scope }} · {{ t('skillLibrary.active') }} <code>{{ entry.activeDigest?.slice(0, 12) }}</code></DialogDescription>
      </div>
    </header>
    <div v-if="detail.isPending.value" role="status" class="space-y-3 p-5">
      <span class="sr-only">{{ t('common.loading') }}</span>
      <div v-for="n in 4" :key="n" class="h-5 w-48 rounded-sm bg-muted" />
    </div>
    <div v-else-if="detail.isError.value" role="alert" class="space-x-2 p-5">
      {{ t('skillLibrary.failed') }}
      <Button variant="outline" @click="detail.refetch()">{{ t('common.retry') }}</Button>
    </div>
    <div v-else-if="data" class="grid min-h-0 grid-cols-[minmax(0,1fr)] sm:grid-cols-[clamp(14rem,24vw,20rem)_minmax(0,1fr)]"
      :class="!selected && 'max-sm:grid-rows-[minmax(0,2fr)_minmax(0,3fr)]'">
      <section ref="explorer" class="flex min-h-0 flex-col border-b bg-sidebar sm:border-r sm:border-b-0"
        :class="{ 'max-sm:hidden': selected }">
        <div class="flex h-11 shrink-0 items-center gap-2 border-b px-4">
          <h2 class="font-medium">{{ t('skillLibrary.files') }}</h2>
          <span class="text-xs text-muted-foreground tabular-nums">{{ data.files?.length ?? 0 }}</span>
        </div>
        <SkillFileTree class="min-h-0 overflow-auto" :files="data.files ?? []" :selected="index" @select="select" />
      </section>
      <section v-if="!selected" class="min-h-0 overflow-auto wrap-anywhere">
        <h2 class="flex h-11 items-center gap-2 border-b px-4 font-medium">
          <Info class="size-4 text-muted-foreground" aria-hidden="true" />{{ t('skillLibrary.overview') }}
        </h2>
        <div class="max-w-4xl space-y-6 p-4 lg:p-6">
          <dl class="grid gap-x-6 gap-y-3 lg:grid-cols-2">
            <div class="lg:col-span-2">
              <dt class="text-xs text-muted-foreground">{{ t('skillLibrary.purpose') }}</dt>
              <dd>{{ entry.taskRoles.map(role => t(`skillLibrary.role.${role}`)).join(' · ') }}</dd>
            </div>
            <template v-for="(value, key) in metadata" :key="key">
              <div v-if="value">
                <dt class="text-xs text-muted-foreground">{{ t(`skillLibrary.field.${key}`) }}</dt>
                <dd :class="{ 'font-mono': key === 'revision' || key === 'version' }">{{ value }}</dd>
              </div>
            </template>
          </dl>
          <ul v-if="warnings.length" class="space-y-2 border-t pt-4">
            <li v-for="message in warnings" :key="message" class="flex items-start gap-2">
              <TriangleAlert class="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />{{ message }}
            </li>
          </ul>
          <p class="text-muted-foreground">{{ t('skillLibrary.choose') }}</p>
        </div>
      </section>
      <section v-else :key="index" class="flex min-h-0 min-w-0 flex-col">
        <div class="flex min-h-11 shrink-0 items-center gap-2 border-b px-2 sm:pl-4">
          <Button ref="back" type="button" variant="ghost" size="icon-sm" class="sm:hidden"
            :aria-label="t('skillLibrary.files')" @click="select()">
            <ArrowLeft class="size-4" aria-hidden="true" />
          </Button>
          <FileText aria-hidden="true" class="hidden size-4 shrink-0 text-muted-foreground sm:block" />
          <span role="status" class="min-w-0 flex-1 truncate text-left font-medium [direction:rtl]" :title="plain(selected.path)"><bdi dir="ltr">{{ plain(selected.path) }}</bdi></span>
          <span class="hidden text-xs text-muted-foreground tabular-nums sm:inline">{{ formatBytes(selected.size) }}</span>
          <template v-if="text !== null">
            <Button variant="ghost" size="icon-sm" :aria-label="t('skillLibrary.wrap')" :title="t('skillLibrary.wrap')"
              :aria-pressed="wrap" class="aria-pressed:bg-accent aria-pressed:text-primary" @click="wrap = !wrap">
              <WrapText aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="icon-sm" :aria-label="t('common.copy')" :title="t('common.copy')" @click="copy(text)">
              <Check v-if="state === 'copied'" aria-hidden="true" />
              <Copy v-else aria-hidden="true" />
            </Button>
          </template>
          <Button variant="ghost" size="sm" class="hidden sm:inline-flex" @click="select()">
            <Info aria-hidden="true" />{{ t('skillLibrary.overview') }}
          </Button>
        </div>
        <p v-if="state === 'copied'" role="status" class="sr-only">{{ t('common.copied') }}</p>
        <p v-if="state === 'failed'" role="alert" class="px-4 py-2">{{ t('apiSamples.copyFailed') }}</p>
        <p v-if="preview.isPending.value" role="status" class="p-4">{{ t('common.loading') }}</p>
        <div v-else-if="preview.isError.value" role="alert" class="space-x-2 p-4">
          {{ t('skillLibrary.failed') }}
          <Button variant="outline" @click="preview.refetch()">{{ t('common.retry') }}</Button>
        </div>
        <template v-else-if="file">
          <p v-if="file.truncated" role="status" class="bg-muted px-4 py-2 text-xs">{{ t('skillLibrary.truncated') }}</p>
          <p v-if="text === null" class="p-4">{{ t('skillLibrary.binary') }}</p>
          <SkillSource v-else class="min-h-0 flex-1" :path="plain(file.file.path)" :text="text" :wrap="wrap" />
          <ScriptAccess v-if="index !== undefined && file.file.kind === 'script' && !preview.isFetching.value"
            class="max-h-[45%] shrink-0 overflow-auto p-4 wrap-anywhere" :index="index" :entry="entry" :sha256="file.file.sha256"
            @changed="emit('changed')" @unavailable="emit('unavailable')" />
        </template>
      </section>
    </div>
  </DialogContent>
</template>

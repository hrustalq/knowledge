<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { FileText, TriangleAlert } from 'lucide-vue-next'
import type { SkillInstallationSummary, SkillTaskRole } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { apiQueryOptions, isApiRequestError } from '@/shared/api/queries'
import { formatDateTime } from '@/shared/utils/format'

const props = defineProps<{
  entry: SkillInstallationSummary
  query: { workspaceId: string; projectId?: string; taskRole?: SkillTaskRole }
}>()
const emit = defineEmits<{ unavailable: [] }>()
const { t } = useI18n()
const { installationId, activeVersionId, activatedAt } = props.entry
const index = ref<number>()
// Keep private content only while expanded. The parent clears the selection
// and revalidates the roster on focus and permission changes.
const options = { retry: false, gcTime: 0, refetchOnWindowFocus: false }
const detail = useQuery({
  ...apiQueryOptions('/v1/skills/installations/{installationId}', { path: { installationId }, query: { ...props.query, expand: 'files' } }),
  ...options,
})
const data = detail.data
const preview = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/skills/installations/{installationId}/files/{index}', {
    path: { installationId, index: index.value ?? 0 },
    query: { ...props.query, activeVersionId: activeVersionId!, activatedAt: activatedAt ?? undefined },
  }),
  ...options,
  enabled: index.value !== undefined && !!activeVersionId,
})))
const file = preview.data
watch([data, detail.error, preview.error], ([current, ...errors]) => {
  if (current && (current.activeVersionId !== activeVersionId || current.activatedAt !== activatedAt)) emit('unavailable')
  if (errors.some(e => isApiRequestError(e) && [401, 403, 404, 409].includes(e.status))) emit('unavailable')
}, { immediate: true })

// Undo the API's single escape pass only for Vue text nodes. Never parse markup.
function plain(text: string) {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&')
}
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
// Keep original inventory indices even when two paths have the same redacted label.
const folders = computed(() => {
  const groups = new Map<string, { name: string; index: number }[]>()
  data.value?.files?.forEach((descriptor, index) => {
    const path = plain(descriptor.path)
    const split = path.lastIndexOf('/') + 1
    const folder = path.slice(0, split)
    const items = groups.get(folder) ?? []
    items.push({ name: path.slice(split), index })
    groups.set(folder, items)
  })
  return groups
})
</script>

<template>
  <div class="space-y-4 px-2 pb-5 pt-1 text-ui [overflow-wrap:anywhere] sm:pl-9">
    <p v-if="detail.isPending.value" role="status">{{ t('common.loading') }}</p>
    <div v-else-if="detail.isError.value" role="alert">
      {{ t('skillLibrary.failed') }}
      <Button variant="outline" @click="detail.refetch()">{{ t('common.retry') }}</Button>
    </div>
    <template v-else-if="data">
      <dl class="grid gap-x-6 gap-y-2 sm:grid-cols-2">
        <template v-for="(value, key) in metadata" :key="key">
          <div v-if="value">
            <dt class="text-xs text-muted-foreground">{{ t(`skillLibrary.field.${key}`) }}</dt>
            <dd>{{ value }}</dd>
          </div>
        </template>
      </dl>
      <ul v-if="warnings.length" class="space-y-1">
        <li v-for="message in warnings" :key="message" class="flex items-start gap-2">
          <TriangleAlert class="mt-0.5 size-4 shrink-0" aria-hidden="true" />{{ message }}
        </li>
      </ul>
      <section class="space-y-2">
        <h2 class="text-sm font-semibold">{{ t('skillLibrary.files') }}</h2>
        <div class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <ul class="max-h-72 overflow-auto p-1">
            <li v-for="[folder, files] in folders" :key="folder">
              <span v-if="folder" class="block py-1 font-mono text-xs text-muted-foreground">{{ folder }}</span>
              <ul :class="{ 'border-l pl-2': folder }">
                <li v-for="item in files" :key="item.index">
                  <button type="button" :aria-pressed="index === item.index" :aria-label="folder + item.name"
                    class="flex min-h-9 w-full items-center gap-2 rounded-md border border-transparent px-2 text-left hover:bg-muted outline-none focus-visible:border-ring focus-visible:ring-ring focus-visible:ring-3 aria-pressed:bg-primary/10 aria-pressed:font-semibold aria-pressed:text-primary"
                    @click="index = item.index">
                    <FileText class="size-4 shrink-0" aria-hidden="true" />{{ item.name }}
                  </button>
                </li>
              </ul>
            </li>
          </ul>
          <div class="min-w-0 rounded-md bg-muted/50 p-3">
            <p v-if="index === undefined" class="text-muted-foreground">{{ t('skillLibrary.choose') }}</p>
            <p v-else-if="preview.isPending.value" role="status">{{ t('common.loading') }}</p>
            <div v-else-if="preview.isError.value" role="alert">
              {{ t('skillLibrary.failed') }}
              <Button variant="outline" @click="preview.refetch()">{{ t('common.retry') }}</Button>
            </div>
            <template v-else-if="file">
              <p role="status" class="mb-2 font-medium">{{ plain(file.file.path) }}</p>
              <p v-if="file.text === null">{{ t('skillLibrary.binary') }}</p>
              <pre v-else tabindex="0" :aria-label="plain(file.file.path)"
                class="max-h-72 overflow-auto whitespace-pre-wrap text-xs outline-none focus-visible:border-ring focus-visible:ring-ring focus-visible:ring-3">{{ plain(file.text) }}</pre>
              <p v-if="file.truncated" class="mt-2 text-xs">{{ t('skillLibrary.truncated') }}</p>
            </template>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>

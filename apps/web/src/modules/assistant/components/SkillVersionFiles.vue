<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { useI18n } from 'vue-i18n'
import type { SkillInstallationDetail, SkillVersionDiff } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { api, apiQueryOptions } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { formatBytes } from '@/shared/utils/format'
import { accessLost, plain, privateRead, type SkillVersion } from '../lib/skill-management'
import SkillFileText from './SkillFileText.vue'

const props = defineProps<{ entry: SkillInstallationDetail; version: SkillVersion }>()
const emit = defineEmits<{ unavailable: [] }>()
const { t } = useI18n()
const workspaceId = getWorkspaceId()
const { versionId, provenance } = props.version
const { installationId, activeVersionId } = props.entry
const index = ref<number>()
const comparing = ref(false)
const file = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/skills/versions/{versionId}/files/{index}', {
    path: { versionId, index: index.value ?? 0 }, query: { workspaceId },
  }),
  ...privateRead, enabled: index.value !== undefined,
})))
const diff = useQuery({
  queryKey: ['/v1/skills/installations/{installationId}/diff', workspaceId, installationId, activeVersionId, versionId],
  ...privateRead, enabled: comparing,
  queryFn: async ({ signal }) => {
    const changes: SkillVersionDiff['changes'] = []
    let offset: string | undefined
    do {
      const page = await api.get('/v1/skills/installations/{installationId}/diff', {
        path: { installationId }, signal, query: { workspaceId, fromVersionId: activeVersionId!, toVersionId: versionId, offset },
      })
      if (page.fromVersionId !== activeVersionId || page.toVersionId !== versionId) throw new Error()
      changes.push(...page.changes)
      offset = page.nextOffset?.toString()
    } while (offset)
    return changes
  },
})
watch([file.error, diff.error], errors => { if (errors.some(accessLost)) emit('unavailable') })
</script>

<template>
  <section class="space-y-3 border-t pt-4">
    <h3 class="font-semibold">{{ t('skillLibrary.files') }}</h3>
    <p>{{ t(`skillLibrary.source.${provenance.source}`) }}
      <span v-for="(part, i) in [provenance.locator, provenance.root, provenance.revision].filter(Boolean)" :key="i"> · {{ plain(part!) }}</span>
    </p>
    <label class="block">{{ t('skillLibrary.choose') }}
      <select v-model="index" class="mt-1 block h-9 w-full rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-ring focus-visible:ring-3">
        <option :value="undefined">{{ t('skillLibrary.files') }}</option>
        <option v-for="(item, i) in version.files" :key="i" :value="i">
          {{ i + 1 }} · {{ plain(item.path) }} · {{ formatBytes(item.size) }} {{ item.kind === 'script' || item.executable ? t('skillInstall.script') : '' }}
        </option>
      </select>
    </label>
    <div v-if="index !== undefined" class="min-w-0 rounded-md bg-muted/50 p-3">
      <p v-if="file.isFetching.value" role="status">{{ t('common.loading') }}</p>
      <div v-else-if="file.error.value" role="alert">
        {{ t('skillLibrary.failed') }}
        <Button variant="outline" @click="file.refetch()">{{ t('common.retry') }}</Button>
      </div>
      <SkillFileText v-else-if="file.data.value" :file="file.data.value" />
    </div>
    <details v-if="activeVersionId && activeVersionId !== versionId" @toggle="comparing = ($event.target as HTMLDetailsElement).open">
      <summary class="cursor-pointer py-2 font-medium">{{ t('skillManage.compare') }}</summary>
      <p v-if="diff.isPending.value" role="status">{{ t('common.loading') }}</p>
      <div v-else-if="diff.error.value" role="alert">
        {{ t('skillLibrary.failed') }}
        <Button variant="outline" @click="diff.refetch()">{{ t('common.retry') }}</Button>
      </div>
      <p v-else-if="!diff.data.value?.length">{{ t('skillManage.identical') }}</p>
      <ul v-else class="divide-y">
        <li v-for="(change, i) in diff.data.value" :key="i" class="space-y-2 py-3">
          <code>{{ plain(change.path) }}</code> · {{ t(`skillManage.status.${change.status}`) }}
          <div class="grid gap-2 sm:grid-cols-2">
            <template v-for="side in (['before', 'after'] as const)" :key="side">
              <div v-if="change[side]" class="min-w-0 space-y-2 rounded-md bg-muted/50 p-3">
                <p>{{ t(`skillManage.${side}`) }} · {{ t(change[side].file.executable ? 'skillManage.executable' : 'skillManage.regular') }}</p>
                <SkillFileText :file="change[side]" />
              </div>
            </template>
          </div>
        </li>
      </ul>
    </details>
  </section>
</template>

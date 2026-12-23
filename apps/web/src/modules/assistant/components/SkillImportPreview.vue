<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { SkillImportPreview } from '@knowledge/contracts'
import { formatBytes } from '@/shared/utils/format'

const props = defineProps<{ preview: SkillImportPreview }>()
const { t, te } = useI18n()
const metadata = computed(() => {
  const { provenance, repository, license, compatibility, sizeBytes, digest, advertisedVersion } = props.preview
  return {
    source: t(`skillLibrary.source.${provenance.source}`),
    locator: provenance.locator,
    repository,
    root: provenance.root === '' ? t('skillInstall.root') : provenance.root,
    revision: provenance.revision,
    version: advertisedVersion,
    license: license || t('skillLibrary.unspecified'),
    compatibility: compatibility || t('skillLibrary.unspecified'),
    size: formatBytes(sizeBytes),
    digest,
  }
})
</script>

<template>
  <section class="space-y-4">
    <h3 class="text-base font-semibold">{{ preview.name }}</h3>
    <dl class="grid gap-x-6 gap-y-2 sm:grid-cols-2">
      <template v-for="(value, key) in metadata" :key="key">
        <div v-if="value">
          <dt class="text-xs text-muted-foreground">{{ t(`skillLibrary.field.${key}`) }}</dt>
          <dd>{{ value }}</dd>
        </div>
      </template>
    </dl>
    <p v-if="preview.scripts.length">{{ t('skillLibrary.scripts') }}</p>
    <ul v-if="preview.warnings.length" class="list-disc space-y-1 pl-5">
      <li v-for="warning in preview.warnings" :key="warning">
        {{ te(`skillInstall.warning.${warning}`) ? t(`skillInstall.warning.${warning}`) : warning }}
      </li>
    </ul>
    <h4 class="font-medium">{{ t('skillLibrary.files') }}</h4>
    <ul tabindex="0" :aria-label="t('skillLibrary.files')" class="max-h-64 divide-y overflow-auto border-y">
      <li v-for="(file, i) in preview.files" :key="i" class="flex justify-between gap-3 py-2">
        <span><code>{{ file.path }}</code>
          <strong v-if="file.kind === 'script' || file.executable"> · {{ t('skillInstall.script') }}</strong>
        </span>
        <span class="shrink-0 tabular-nums">{{ formatBytes(file.size) }}</span>
      </li>
    </ul>
  </section>
</template>

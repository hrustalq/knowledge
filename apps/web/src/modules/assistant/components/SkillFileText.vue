<script setup lang="ts">
import type { SkillFilePreview } from '@knowledge/contracts'
import { useI18n } from 'vue-i18n'
import { plain } from '../lib/skill-management'

defineProps<{ file: SkillFilePreview }>()
const { t } = useI18n()
</script>

<template>
  <p v-if="file.text === null">{{ t('skillLibrary.binary') }}</p>
  <pre v-else tabindex="0" :aria-label="plain(file.file.path)"
    class="max-h-72 overflow-auto whitespace-pre-wrap text-xs outline-none focus-visible:border-ring focus-visible:ring-ring focus-visible:ring-3">{{ plain(file.text) }}</pre>
  <p v-if="file.truncated" class="mt-2 text-xs">{{ t('skillLibrary.truncated') }}</p>
</template>

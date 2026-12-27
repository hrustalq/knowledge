<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { SUPPORTED_LOCALES, type Locale } from '@knowledge/contracts'

const copy = defineModel<Record<Locale, string>>({ required: true })
defineProps<{ title: string }>()
const { t } = useI18n()
</script>

<template>
  <fieldset class="grid min-w-0 gap-3 sm:grid-cols-2">
    <legend class="mb-2 font-medium">{{ title }}</legend>
    <label v-for="lang in SUPPORTED_LOCALES" :key="lang">
      {{ t(`admin.draft.${lang}`) }}
      <span v-if="!copy[lang].trim()" class="text-destructive"> · {{ t('admin.draft.missing') }}</span>
      <textarea v-model="copy[lang]" :lang="lang" rows="2" maxlength="1000" />
    </label>
  </fieldset>
</template>

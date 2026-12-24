<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { SkillImportStatusResponse } from '@knowledge/contracts'
import { Folder, ChevronRight } from 'lucide-vue-next'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { Label } from '@knowledge/ui/label'

const props = defineProps<{ job: SkillImportStatusResponse; busy: boolean }>()
defineEmits<{ select: [root: string] }>()
const { t } = useI18n()
const query = ref('')
const pinned = computed(() => props.job.choices[0])
const folders = computed(() => {
  const filter = query.value.trim().toLowerCase()
  return props.job.choices.filter(({ root }) => (root || t('skillInstall.root')).toLowerCase().includes(filter))
})
</script>

<template>
  <fieldset v-if="pinned" :disabled="busy" class="min-w-0 space-y-4">
    <legend class="text-base font-semibold">{{ t('skillInstall.choose') }}</legend>
    <dl class="grid gap-x-6 gap-y-2 @lg:grid-cols-[2fr_3fr]">
      <div>
        <dt class="text-xs text-muted-foreground">{{ t('skillLibrary.field.repository') }}</dt>
        <dd>{{ pinned.repository }}</dd>
      </div>
      <div>
        <dt class="text-xs text-muted-foreground">{{ t('skillLibrary.field.revision') }}</dt>
        <dd><code class="text-xs">{{ pinned.revision }}</code></dd>
      </div>
    </dl>
    <Label v-if="job.choices.length > 1" class="grid min-w-0 gap-1.5 text-ui">
      {{ t('skillInstall.search') }}
      <Input v-model="query" type="search" autocomplete="off" />
    </Label>
    <p role="status" class="text-ui text-muted-foreground">
      {{ folders.length ? t('skillInstall.matches', { count: folders.length, total: job.choices.length }) : t('skillInstall.noFolders') }}
    </p>
    <ul v-if="folders.length" class="max-h-64 divide-y overflow-auto border-y p-1">
      <li v-for="choice in folders" :key="choice.root">
        <Button variant="ghost" type="button" class="h-auto min-h-11 w-full justify-start gap-3 px-2 py-2 text-left font-normal whitespace-normal"
          @click="$emit('select', choice.root)">
          <Folder aria-hidden="true" class="text-muted-foreground" />
          <span class="min-w-0">
            <strong v-if="job.source !== 'github'" class="block">{{ choice.name }}</strong>
            <code>{{ choice.root || t('skillInstall.root') }}</code>
          </span>
          <ChevronRight aria-hidden="true" class="ml-auto text-muted-foreground" />
        </Button>
      </li>
    </ul>
  </fieldset>
</template>

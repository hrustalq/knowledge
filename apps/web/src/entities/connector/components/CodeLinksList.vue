<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RefreshCw, Unlink } from 'lucide-vue-next'
import { Button } from '@knowledge/ui/button'
import { confirm } from '@knowledge/ui/confirm'
import type { CodeLink } from '@knowledge/contracts'
import { api } from '@/shared/api/client'
import { errorMessage } from '@/shared/api/errors'

const props = defineProps<{
  connectionId: string
  links: CodeLink[]
  projectName: (id: string) => string
  documentName: (id: string) => string
}>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const busy = ref(false)
const error = ref('')
async function change(link: CodeLink, remove: boolean) {
  if (remove && !await confirm({
    title: t('connectors.link.code.unlink'),
    description: t('connectors.link.code.confirm', { repo: link.repoUrl }),
    action: t('connectors.link.code.unlink'),
    destructive: true,
  })) return
  busy.value = true
  error.value = ''
  const id = props.connectionId
  try {
    if (remove) await api.delete('/v1/connections/{id}/code-links/{bindingId}', { path: { id, bindingId: link.id } })
    else await api.post('/v1/connections/{id}/code-indexes/{repositoryId}/refresh', { path: { id, repositoryId: link.repositoryId } })
    emit('changed')
  } catch (e) {
    error.value = errorMessage(e, t)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section v-if="links.length" class="space-y-1 text-xs">
    <h3 class="text-sm font-medium">{{ t('connectors.link.code.linked') }}</h3>
    <ul class="max-h-56 divide-y overflow-y-auto">
      <li v-for="link in links" :key="link.id" class="flex items-center gap-2 py-2">
        <div class="min-w-0 flex-1 space-y-0.5">
          <p class="break-all font-mono">{{ link.repoUrl.replace(/^https?:\/\//, '') }}<template v-if="link.branch"> · {{ link.branch }}</template><template v-if="link.folder"> / {{ link.folder }}</template></p>
          <p class="text-muted-foreground break-words">
            {{ link.projectId ? projectName(link.projectId) : t('connectors.link.code.workspace') }}
            <template v-if="link.documentId"> / {{ documentName(link.documentId) }}</template>
            · {{ t(`connectors.link.code.${link.status}`) }}
            <span v-if="link.headSha" class="font-mono">{{ link.headSha.slice(0, 7) }}</span>
          </p>
          <details v-if="link.submodules.length">
            <summary class="cursor-pointer">{{ t('connectors.link.code.modules', { count: link.submodules.length }) }}</summary>
            <p v-for="child in link.submodules" :key="child.path" class="break-all pl-3">
              {{ child.path }} · {{ child.commit?.slice(0, 7) }} {{ t(`connectors.link.code.${child.status}`) }}
            </p>
          </details>
        </div>
        <Button size="sm" variant="ghost" class="size-8 p-0" :disabled="busy || link.status === 'indexing'" :aria-label="t('connectors.link.code.refresh')" :title="t('connectors.link.code.refresh')" @click="change(link, false)">
          <RefreshCw class="size-3.5" />
        </Button>
        <Button size="sm" variant="ghost" class="size-8 p-0" :disabled="busy" :aria-label="t('connectors.link.code.unlink')" :title="t('connectors.link.code.unlink')" @click="change(link, true)">
          <Unlink class="size-3.5" />
        </Button>
      </li>
    </ul>
    <p v-if="error" class="text-destructive" role="alert">{{ error }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useQuery } from '@tanstack/vue-query'
import { Input } from '@knowledge/ui/input'
import { Button } from '@knowledge/ui/button'
import { Skeleton } from '@knowledge/ui/skeleton'
import { apiQueryOptions } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { createLocalSearch } from '@/shared/utils/local-search'
import StarButton from './StarButton.vue'

const props = defineProps<{ stars: string[]; ready: boolean }>()
const emit = defineEmits<{ star: [id: string] }>()
const { t } = useI18n()
const search = ref('')
const input = ref<InstanceType<typeof Input>>()
const list = ref<HTMLUListElement>()
const needle = computed(() => search.value.trim())
const nav = useQuery(computed(() => ({
  ...apiQueryOptions('/v1/documents/nav', { query: { workspaceId: getWorkspaceId() } }),
  enabled: props.ready && (!!needle.value || props.stars.length > 0),
})))
// Resolve only through the current ACL-filtered title index. Never persist page titles.
const pages = computed(() => nav.data.value?.pages ?? [])
const byId = computed(() => new Map(pages.value.map((page) => [page.documentId, page])))
const find = computed(() => createLocalSearch(pages.value, { keys: [{ name: 'title' }], allWords: true }))
const results = computed(() => {
  if (needle.value) return find.value(needle.value).slice(0, 30).map(({ item }) => item)
  return props.stars.flatMap((id) => byId.value.get(id) ?? [])
})

async function toggle(id: string, index: number) {
  emit('star', id)
  // Search results stay put. In the saved list the focused row just disappeared.
  if (needle.value) return
  await nextTick()
  const buttons = list.value?.querySelectorAll('button')
  if (buttons?.length) buttons[Math.min(index, buttons.length - 1)]?.focus()
  else input.value?.$el.focus()
}
</script>

<template>
  <p v-if="!ready" class="px-4 py-4 text-sm text-muted-foreground">{{ t('home.starred.local') }}</p>
  <div v-if="ready" class="sticky top-0 z-10 bg-card px-3 py-2">
    <Input ref="input" v-model="search" type="search" :placeholder="t('home.starred.search')" :aria-label="t('home.starred.search')" class="h-8" />
  </div>
  <div v-if="nav.isLoading.value" class="space-y-2 px-4 py-2">
    <Skeleton class="h-5 w-3/4" /><Skeleton class="h-5 w-1/2" />
  </div>
  <div v-else-if="nav.isError.value" class="px-4 py-2 text-sm">
    {{ t('home.starred.failed') }}
    <Button variant="link" size="sm" @click="nav.refetch()">{{ t('common.retry') }}</Button>
  </div>
  <p v-else-if="ready && !results.length" class="px-4 py-2 text-sm text-muted-foreground" role="status">
    {{ t(needle ? 'home.starred.none' : 'home.starred.empty') }}
  </p>
  <ul v-else-if="ready" ref="list" class="grid divide-y @lg:grid-cols-2">
    <li v-for="(page, index) in results" :key="page.documentId" class="flex min-w-0 items-center gap-2 py-1 pr-2 pl-4">
      <RouterLink :to="`/documents/${page.documentId}`" :title="page.title" class="min-w-0 flex-1 truncate rounded-sm py-1 text-sm font-medium outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring">
        {{ page.title }}
      </RouterLink>
      <StarButton :title="page.title" :starred="stars.includes(page.documentId)" @click="toggle(page.documentId, index)" />
    </li>
  </ul>
</template>

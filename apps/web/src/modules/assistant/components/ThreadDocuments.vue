<script setup lang="ts">
// A thread's structured sources include search results even if no page was
// retrieved. Keep them separate from reads and older links with unknown status.
import { useI18n } from 'vue-i18n'
import { computed, ref, watch } from 'vue'
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import { Button } from '@knowledge/ui/button'
import ThreadArtifact from './ThreadArtifact.vue'
import { isChatSource, isPageSource, isWebSource, assistantSourceKey } from '@knowledge/contracts'
import { useAssistantStore, SourceChip } from '@/entities/assistant'

defineProps<{ inSheet?: boolean }>()
const { t } = useI18n()

const assistant = useAssistantStore()
const pageSize = 10
const limit = ref(pageSize)
watch(() => assistant.view.id, () => { limit.value = pageSize })

const pages = computed(() => assistant.documentsTouched.filter(isPageSource))
const web = computed(() => assistant.documentsTouched.filter(isWebSource))
const webGroups = computed(() => [
  { title: t('chat.fromTheWeb'), sources: web.value.filter(s => s.retrieval !== 'search') },
  { title: t('assistant.provenance.found'), sources: web.value.filter(s => s.retrieval === 'search') },
].filter(group => group.sources.length))
// Chat (#339) is a third promise again: said by people, kept masked and only
// for the group's retention, never reviewed as a page is.
const chat = computed(() => assistant.documentsTouched.filter(isChatSource))
</script>

<template>
  <aside data-rail="sources" :aria-label="t('chat.detailsTitle')" class="h-full shrink-0 flex-col bg-background" :class="inSheet ? 'w-full' : 'w-72 border-l'">
    <TabsRoot :key="assistant.view.id ?? 'new'" default-value="sources" class="flex min-h-0 flex-1 flex-col">
      <TabsList
        :aria-label="t('chat.detailsTitle')"
        class="flex h-14 shrink-0 items-stretch gap-2 border-b px-2"
        :class="{ 'pr-12': inSheet }"
      >
        <TabsTrigger value="sources" class="kn-rail-tab">{{ t('chat.sourcesTitle') }}</TabsTrigger>
        <TabsTrigger value="artifacts" class="kn-rail-tab">
          {{ t('chat.artifactsTitle') }}
          <span v-if="assistant.openedRequests.length" class="text-xs tabular-nums text-muted-foreground">
            {{ assistant.openedRequests.length }}
          </span>
        </TabsTrigger>
      </TabsList>

      <TabsContent value="artifacts" class="quiet-scroll min-h-0 flex-1 overflow-y-auto p-2">
        <p v-if="!assistant.openedRequests.length" class="px-2 py-1 text-xs leading-relaxed text-muted-foreground">
          {{ t('chat.noArtifactsYet') }}
        </p>
        <template v-else>
          <h3 class="kn-src-heading">{{ t('nav.mergeRequests') }}</h3>
          <ul class="space-y-0.5">
            <ThreadArtifact v-for="n in assistant.openedRequests.slice(0, limit)" :key="n" :number="n" />
          </ul>
          <Button v-if="assistant.openedRequests.length > limit" variant="ghost" size="sm" class="w-full" @click="limit += pageSize">
            {{ t('common.loadMore') }}
          </Button>
        </template>
      </TabsContent>

      <!-- `overflow-x-hidden` is the safety net, not the fix: every row must fit
           on its own (SourceChip's host line). It keeps one long unbroken title
           from turning the whole rail into a panning surface (#1536). -->
      <TabsContent value="sources" class="quiet-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-2">
        <p
          v-if="pages.length === 0 && web.length === 0 && chat.length === 0"
          class="px-2 py-1 text-xs leading-relaxed text-muted-foreground"
        >
          {{ t('chat.noSourcesYet') }}
        </p>

        <template v-else>
          <p class="px-2 pt-1 pb-2 text-caption leading-relaxed text-muted-foreground">
            {{ t('chat.sourcesHint') }}
          </p>
          <!-- Group headings appear only once both groups can exist, so a thread
               that never left the workspace looks exactly as it did before. -->
          <section v-if="pages.length" class="mb-1">
            <h3 v-if="web.length || chat.length" class="kn-src-heading">{{ t('chat.pagesInChat') }}</h3>
            <ul class="space-y-0.5">
              <li v-for="doc in pages" :key="assistantSourceKey(doc)">
                <SourceChip :source="doc" variant="row" card-side="left" />
              </li>
            </ul>
          </section>

          <section v-if="chat.length" class="mb-1">
            <h3 class="kn-src-heading">{{ t('chat.fromChat') }}</h3>
            <ul class="space-y-0.5">
              <li v-for="source in chat" :key="assistantSourceKey(source)">
                <SourceChip :source="source" variant="row" card-side="left" />
              </li>
            </ul>
          </section>

          <section v-for="group in webGroups" :key="group.title">
            <h3 class="kn-src-heading">{{ group.title }}</h3>
            <ul class="space-y-0.5">
              <li v-for="source in group.sources" :key="assistantSourceKey(source)">
                <SourceChip :source="source" variant="row" card-side="left" />
              </li>
            </ul>
          </section>
          <p v-if="web.length" class="mt-2 px-2 text-caption leading-relaxed text-muted-foreground">
            {{ t('chat.webNotSaved') }}
          </p>
        </template>
      </TabsContent>
    </TabsRoot>
  </aside>
</template>

<style scoped>
.kn-rail-tab {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  padding-inline: 0.5rem;
  border-bottom: 2px solid transparent;
  color: var(--muted-foreground);
  font-size: var(--kn-text-ui);
  font-weight: 500;
}
.kn-rail-tab:hover,
.kn-rail-tab[data-state='active'] {
  color: var(--foreground);
}
.kn-rail-tab[data-state='active'] {
  border-color: var(--primary);
}
.kn-rail-tab:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
}

.kn-src-heading {
  padding: 0.375rem 0.5rem 0.25rem;
  color: var(--muted-foreground);
  font-size: var(--kn-text-caption);
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
</style>

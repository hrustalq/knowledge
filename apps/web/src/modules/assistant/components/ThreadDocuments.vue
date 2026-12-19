<script setup lang="ts">
// A thread's structured sources include search results even if no page was
// retrieved. Keep them separate from reads and older links with unknown status.
import { useI18n } from 'vue-i18n'
import { computed } from 'vue'
import { isChatSource, isPageSource, isWebSource } from '@knowledge/contracts'
import { assistantSourceKey } from '@knowledge/contracts'
import { useAssistantStore } from '@/entities/assistant'
import { SourceChip } from '@/entities/assistant'

const { t } = useI18n()

const assistant = useAssistantStore()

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
  <aside data-rail="sources" class="flex h-full w-72 shrink-0 flex-col border-l bg-background">
    <!-- h-14 to land on the same divider line as the rail and the chat header. -->
    <header class="flex h-14 shrink-0 flex-col justify-center border-b px-4">
      <h2 class="text-sm font-semibold">{{ t('chat.sourcesTitle') }}</h2>
    </header>

    <!-- `overflow-x-hidden` is the safety net, not the fix: every row must fit
         on its own (SourceChip's host line). It keeps one long unbroken title
         from turning the whole rail into a panning surface (#1536). -->
    <div class="quiet-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-2">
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
    </div>
  </aside>
</template>

<style scoped>
.kn-src-heading {
  padding: 0.375rem 0.5rem 0.25rem;
  color: var(--muted-foreground);
  font-size: var(--kn-text-caption);
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
</style>

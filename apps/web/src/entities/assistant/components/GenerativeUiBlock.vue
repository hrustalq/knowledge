<script setup lang="ts">
// Generative UI: dispatches an AssistantUiBlock to the SAME existing
// components used elsewhere in the product — GraphView/ActivityFeed/SearchWidget
// on document pages — so a chat reply can show the real interactive view
// instead of describing it in prose. No bespoke chat-only widget logic lives
// here, only a label + existing Card chrome around whichever component the
// backend picked.
//
// The second kind of block is an A2UI surface (docs/features/92): the model's
// own declarative components, drawn by @knowledge/a2ui with the catalog's
// primitives and the same domain components registered on top.
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AssistantUiBlock, AssistantViewBlock } from '@knowledge/contracts'
import type { A2uiActionMessage } from '@knowledge/a2ui'
import { A2uiSurface, type A2uiComponentRegistry } from '@knowledge/a2ui/components'
import { Card, CardContent, CardHeader, CardTitle } from '@knowledge/ui/card'
import { BoardPanel } from '@/entities/board'
import { GraphView } from '@/entities/graph'
import { ActivityFeed } from '@/entities/document'
import { MergeRequestReview } from '@/entities/merge-request'
import { SearchWidget } from '@/entities/search'

const props = defineProps<{ block: AssistantUiBlock }>()
const emit = defineEmits<{ action: [message: A2uiActionMessage] }>()
const { t, locale } = useI18n()

/** The catalog's domain components — the package declares them, the app draws them. */
const domain: A2uiComponentRegistry = {
  Graph: GraphView, Activity: ActivityFeed, Search: SearchWidget, MergeRequest: MergeRequestReview,
  BoardTask: BoardPanel, ProjectBoard: BoardPanel,
}

const view = computed<AssistantViewBlock | null>(() =>
  props.block.component === 'a2ui' ? null : props.block,
)

/** Message keys, resolved with `t()` at render. */
const TITLES: Record<AssistantViewBlock['component'], string> = {
  graph: 'graph.dependencyGraph',
  activity: 'assistant.block.activity',
  search: 'common.search',
}
</script>

<template>
  <A2uiSurface
    v-if="props.block.component === 'a2ui'"
    :messages="props.block.messages"
    :surface-id="props.block.surfaceId"
    :locale="locale"
    :components="domain"
    @action="emit('action', $event)"
  />
  <Card v-else-if="view" class="overflow-hidden">
    <CardHeader class="pb-2">
      <CardTitle class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {{ t(TITLES[view.component]) }}
      </CardTitle>
    </CardHeader>
    <CardContent>
      <GraphView v-if="view.component === 'graph'" :document-id="(view.props.documentId as string)" />
      <!-- Capped and folded: this sits inside the transcript, which owns the
           scroll. A feed with its own scrollport and infinite paging fights it. -->
      <ActivityFeed
        v-else-if="view.component === 'activity'"
        :document-id="(view.props.documentId as string | undefined)"
        :limit="8"
        collapsible
      />
      <SearchWidget
        v-else-if="view.component === 'search'"
        :initial-query="(view.props.initialQuery as string | undefined)"
      />
    </CardContent>
  </Card>
</template>

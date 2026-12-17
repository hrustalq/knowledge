<script setup lang="ts">
// The renderer. A surface's messages become one live tree, drawn with the
// app's own components as they arrive: prose stays prose, and where the model
// asked for something interactive it gets the same cards, inputs and buttons
// the rest of the product uses.
//
// It holds no domain knowledge — the app registers whatever the catalog
// declares and the package cannot draw (Graph, Activity, Search, MergeRequest).
import { computed, h, provide, ref, watch } from 'vue'
import {
  applyMessage,
  emptySurface,
  setSurfaceValue,
  type A2uiActionMessage,
  type A2uiChildRef,
  type A2uiMessage,
  type A2uiSurfaceState,
  type A2uiSurfaces,
} from '@knowledge/a2ui'
import A2uiChildren from './A2uiChildren'
import A2uiNode from './A2uiNode.vue'
import { A2UI_CONTEXT, A2UI_RENDER, type A2uiComponentRegistry, type A2uiRenderContext } from './injection'
import { basicA2uiComponents } from './registry'

const props = withDefaults(
  defineProps<{
    /** The turn's agent messages, in order. A later render applies only the new ones. */
    messages?: A2uiMessage[]
    /** A surface handed over already applied, for a host that owns the state itself. */
    surface?: A2uiSurfaceState
    /** Which surface to show when the messages carry more than one; the first otherwise. */
    surfaceId?: string
    /** BCP 47 tag the catalog's formatting functions use. */
    locale?: string
    /** The app's own components (Graph, Activity, Search, MergeRequest) — merged over the built-in catalog. */
    components?: A2uiComponentRegistry
  }>(),
  { locale: 'en' },
)

const emit = defineEmits<{ action: [message: A2uiActionMessage] }>()

const ROOT: A2uiChildRef[] = [{ id: 'root' }]

const surfaces = ref<A2uiSurfaces>(props.surface ? { [props.surface.surfaceId]: props.surface } : {})
/** How many of `messages` have been folded in already — the surface's own edits survive a re-render. */
const applied = ref(0)

watch(
  () => props.messages ?? [],
  (messages) => {
    let next = surfaces.value
    if (messages.length < applied.value) {
      // The host replaced the turn's log (a rewind): start over, nothing to keep.
      next = {}
      applied.value = 0
    }
    for (let index = applied.value; index < messages.length; index++) {
      next = applyMessage(next, messages[index])
    }
    applied.value = messages.length
    surfaces.value = next
  },
  { immediate: true },
)

const active = computed<A2uiSurfaceState | null>(() => {
  if (props.surfaceId) return surfaces.value[props.surfaceId] ?? null
  return Object.values(surfaces.value)[0] ?? null
})

/** Two-way binding: an input wrote its path, so the surface's data model did too. */
function setValue(path: string, value: unknown): void {
  const current = active.value
  if (!current) return
  surfaces.value = { ...surfaces.value, [current.surfaceId]: setSurfaceValue(current, path, value) }
}

const context: A2uiRenderContext = {
  surface: computed(() => active.value ?? emptySurface('')),
  registry: computed<A2uiComponentRegistry>(() => ({ ...basicA2uiComponents, ...props.components })),
  locale: computed(() => props.locale),
  setValue,
  emitAction: (message) => emit('action', message),
}
provide(A2UI_CONTEXT, context)
provide(A2UI_RENDER, (refs) =>
  refs.map((ref) =>
    h(A2uiNode, {
      key: `${ref.id}:${ref.scope ?? ''}:${ref.index ?? ''}`,
      id: ref.id,
      scope: ref.scope,
      index: ref.index,
    }),
  ),
)
</script>

<template>
  <A2uiChildren v-if="active" :refs="ROOT" />
</template>

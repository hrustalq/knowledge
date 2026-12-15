<script setup lang="ts">
// One component of a surface: resolve its props against the data model, wire
// a bound input back to its path, hand a click to its action, and draw it with
// the Vue component the registry names for its catalog component.
import { computed, type Component } from 'vue'
import {
  boundPath,
  componentAction,
  eventActionMessage,
  resolveChildren,
  resolveComponentProps,
  type A2uiComponent,
} from '@knowledge/a2ui'
import { useA2ui } from './injection'

const props = defineProps<{
  /** Component id within the current surface. */
  id: string
  /** Absolute pointer of the list item this node reads from, inside a template repeat. */
  scope?: string
  /** 0-based position of that item. */
  index?: number
}>()

const ctx = useA2ui()

const definition = computed<A2uiComponent | undefined>(() => ctx.surface.value.components[props.id])

const renderer = computed<Component | undefined>(() =>
  definition.value ? ctx.registry.value[definition.value.component] : undefined,
)

const resolved = computed<Record<string, unknown>>(() =>
  definition.value
    ? resolveComponentProps(ctx.surface.value, definition.value, {
        locale: ctx.locale.value,
        scope: props.scope,
        index: props.index,
      })
    : {},
)

const childRefs = computed(() =>
  definition.value ? resolveChildren(ctx.surface.value, definition.value, props.scope) : [],
)

/** An input bound to a path wrote a new value: that is a data model edit. */
function setBound(name: string, value: unknown): void {
  const component = definition.value
  const path = component ? boundPath(component[name], props.scope) : null
  if (path) ctx.setValue(path, value)
}

function triggerAction(): void {
  const component = definition.value
  if (!component) return
  const action = componentAction(component)
  if (!action) return
  if ('event' in action) {
    ctx.emitAction(
      eventActionMessage(ctx.surface.value, component.id, action, {
        locale: ctx.locale.value,
        scope: props.scope,
        index: props.index,
      }),
    )
    return
  }
  // The one catalog function a click can run locally: a link opens without a
  // round trip to the agent.
  if (action.functionCall.call === 'openUrl') {
    const url = action.functionCall.args?.url
    if (typeof url === 'string') window.open(url, '_blank', 'noopener')
  }
}

/**
 * Props, child refs and listeners in one binding object. A prop the catalog
 * lets the person edit (`{"@path": …}`) is handed an `onUpdate:<prop>` that
 * writes the path — the renderer never hard-codes which fields are inputs.
 */
const bindings = computed<Record<string, unknown>>(() => {
  const component = definition.value
  const bind: Record<string, unknown> = { ...resolved.value }
  if (!component) return bind
  if (component.child !== undefined || component.children !== undefined) bind.refs = childRefs.value
  for (const [name, value] of Object.entries(component)) {
    if (boundPath(value, props.scope)) bind[`onUpdate:${name}`] = (next: unknown) => setBound(name, next)
  }
  if (componentAction(component)) bind.onAction = triggerAction
  return bind
})
</script>

<template>
  <component :is="renderer" v-if="renderer" v-bind="bindings" />
</template>

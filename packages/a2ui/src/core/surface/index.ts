/**
 * The surface engine: what a list of A2UI messages means.
 *
 * Pure functions over a value — apply a message, get the next state; resolve
 * a component's properties against its data model; read its children; turn a
 * click into the outbound `action` message. Nothing here knows about Vue, and
 * the API imports it to validate what the model emitted before a client ever
 * sees it.
 */
import {
  A2UI_VERSION,
  type A2uiAction,
  type A2uiActionMessage,
  type A2uiChildListTemplate,
  type A2uiComponent,
  type A2uiEventAction,
  type A2uiMessage,
  type A2uiSurfaceState,
  type A2uiSurfaces,
} from '@knowledge/a2ui/protocol'
import { getAtPointer, setAtPointer } from '@knowledge/a2ui/pointer'
import { resolveDynamic, resolvePath, type A2uiResolveContext } from '@knowledge/a2ui/functions'

/** Props that link to other components or hold protocol structure — never data-bound. */
const STRUCTURAL_PROPS = new Set(['id', 'component', 'child', 'children', 'action'])

/** A child to render: a component id, and the list item it may read from. */
export interface A2uiChildRef {
  id: string
  /** Absolute pointer of this repeat's item; undefined outside a list template. */
  scope?: string
  index?: number
}

export function emptySurface(surfaceId: string, catalogId: string | null = null): A2uiSurfaceState {
  return { surfaceId, catalogId, components: {}, dataModel: {} }
}

function indexComponents(components: A2uiComponent[]): Record<string, A2uiComponent> {
  const byId: Record<string, A2uiComponent> = {}
  for (const component of components) {
    if (typeof component?.id === 'string' && component.id) byId[component.id] = component
  }
  return byId
}

/**
 * One message, applied. An update aimed at a surface that does not exist is
 * dropped rather than invented: a client that missed `createSurface` shows
 * nothing instead of a half-surface nothing can link.
 */
export function applyMessage(surfaces: A2uiSurfaces, message: A2uiMessage): A2uiSurfaces {
  if ('createSurface' in message && message.createSurface) {
    const { surfaceId, catalogId, components, dataModel } = message.createSurface
    return {
      ...surfaces,
      [surfaceId]: {
        surfaceId,
        catalogId: catalogId ?? null,
        components: indexComponents(components ?? []),
        dataModel: dataModel && typeof dataModel === 'object' ? dataModel : {},
      },
    }
  }
  if ('updateComponents' in message && message.updateComponents) {
    const { surfaceId, components } = message.updateComponents
    const surface = surfaces[surfaceId]
    if (!surface) return surfaces
    return {
      ...surfaces,
      [surfaceId]: { ...surface, components: { ...surface.components, ...indexComponents(components) } },
    }
  }
  if ('updateDataModel' in message && message.updateDataModel) {
    const { surfaceId, path, value } = message.updateDataModel
    const surface = surfaces[surfaceId]
    if (!surface) return surfaces
    const dataModel =
      !path || path === '/'
        ? value !== null && typeof value === 'object' && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : {}
        : setAtPointer(surface.dataModel, path, value)
    return { ...surfaces, [surfaceId]: { ...surface, dataModel } }
  }
  if ('deleteSurface' in message && message.deleteSurface) {
    const next = { ...surfaces }
    delete next[message.deleteSurface.surfaceId]
    return next
  }
  return surfaces
}

/** A whole turn's messages, applied in order. */
export function applyMessages(messages: readonly A2uiMessage[], initial: A2uiSurfaces = {}): A2uiSurfaces {
  return messages.reduce(applyMessage, initial)
}

/** Two-way binding: an input changed, so the surface's data model did too. */
export function setSurfaceValue(
  surface: A2uiSurfaceState,
  path: string,
  value: unknown,
): A2uiSurfaceState {
  return { ...surface, dataModel: setAtPointer(surface.dataModel, path, value) }
}

/** Whether a resolved value is `{ "@path": … }` — an input bound to the data model. */
export function boundPath(value: unknown, scope?: string): string | null {
  if (value === null || typeof value !== 'object') return null
  const path = (value as Record<string, unknown>)['@path']
  return typeof path === 'string' ? resolvePath(path, scope) : null
}

/** The `action` a component declares, if any. */
export function componentAction(component: A2uiComponent): A2uiAction | null {
  const action = component.action
  if (!action || typeof action !== 'object') return null
  if ('event' in action || 'functionCall' in action) return action as A2uiAction
  return null
}

/**
 * The component's own props, every binding resolved. The protocol keys (`id`,
 * `component`, the child links, `action`) are the renderer's, not props.
 */
export function resolveComponentProps(
  surface: A2uiSurfaceState,
  component: A2uiComponent,
  ctx: { locale?: string; scope?: string; index?: number } = {},
): Record<string, unknown> {
  const resolveCtx: A2uiResolveContext = {
    dataModel: surface.dataModel,
    locale: ctx.locale,
    scope: ctx.scope,
    index: ctx.index,
  }
  const props: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(component)) {
    if (STRUCTURAL_PROPS.has(key)) continue
    props[key] = resolveDynamic(value, resolveCtx)
  }
  return props
}

/** The children of a component, with the scope each one reads from. */
export function resolveChildren(
  surface: A2uiSurfaceState,
  component: A2uiComponent,
  scope?: string,
): A2uiChildRef[] {
  if (typeof component.child === 'string') return [{ id: component.child }]
  const children = component.children
  if (Array.isArray(children)) {
    return children.filter((id): id is string => typeof id === 'string').map((id) => ({ id }))
  }
  if (children && typeof children === 'object') {
    const template = children as Partial<A2uiChildListTemplate>
    if (typeof template.path !== 'string' || typeof template.componentId !== 'string') return []
    const absolute = resolvePath(template.path, scope)
    const items = getAtPointer(surface.dataModel, absolute)
    if (!Array.isArray(items)) return []
    return items.map((_item, index) => ({ id: template.componentId as string, scope: `${absolute}/${index}`, index }))
  }
  return []
}

/** The outbound message for an `action.event` — its context resolved, `userMessage` included when set. */
export function eventActionMessage(
  surface: A2uiSurfaceState,
  componentId: string,
  action: A2uiEventAction,
  options: { locale?: string; scope?: string; index?: number; now?: Date } = {},
): A2uiActionMessage {
  const ctx: A2uiResolveContext = {
    dataModel: surface.dataModel,
    locale: options.locale,
    scope: options.scope,
    index: options.index,
  }
  const context: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(action.event.context ?? {})) {
    context[key] = resolveDynamic(value, ctx)
  }
  const userMessage = action.event.userMessage === undefined ? undefined : resolveDynamic(action.event.userMessage, ctx)
  if (typeof userMessage === 'string' && userMessage) context.userMessage = userMessage
  return {
    version: A2UI_VERSION,
    action: {
      name: action.event.name,
      surfaceId: surface.surfaceId,
      sourceComponentId: componentId,
      timestamp: (options.now ?? new Date()).toISOString(),
      context,
    },
  }
}

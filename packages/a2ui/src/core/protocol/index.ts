/**
 * A2UI wire protocol, v1.0 (https://a2ui.org/specification/v1.0-a2ui/).
 *
 * Only what an AI session needs: a surface opened per answer, components
 * referenced by id from one flat list, a JSON data model that properties bind
 * to, and the `action` message a click sends back to the agent. Declarative
 * data only — nothing here, and nothing the model emits, is code.
 */

/** The protocol version this package speaks. */
export const A2UI_VERSION = '1.0' as const
export type A2uiVersion = typeof A2UI_VERSION

/** RFC 6901 JSON Pointer into a surface's data model, e.g. `/booking/seat`. */
export type A2uiPointer = string

/** A call to a catalog function, evaluated by the renderer (or the agent). */
export interface A2uiFunctionCall {
  '@call': string
  args?: Record<string, unknown>
}

/** Reads the data model (`@path`) or evaluates a function (`@call`). */
export type A2uiBinding = { '@path': A2uiPointer } | A2uiFunctionCall

/** A literal or a binding — the shape every dynamic component property takes. */
export type A2uiDynamic<T = unknown> = T | A2uiBinding

/** Ask the agent to act: the renderer sends an `action` message and waits for updates. */
export interface A2uiEventAction {
  event: {
    name: string
    /** Values sent with the event; bindings inside are resolved first. */
    context?: Record<string, unknown>
    /** One line describing what the person did, for the transcript. */
    userMessage?: A2uiDynamic<string>
  }
}

/** Run a catalog function without starting an agent turn. */
export interface A2uiFunctionAction {
  functionCall: { call: string; args?: Record<string, unknown> }
}

export type A2uiAction = A2uiEventAction | A2uiFunctionAction

/**
 * One component definition. `id` and `component` are the protocol's; every
 * other key is a property the catalog declares (`child` / `children` link to
 * other components by id, the rest are the component's own props).
 */
export interface A2uiComponent {
  id: string
  component: string
  /** A single child component id (`Card`, `Button`, `Modal`). */
  child?: string
  /** Child component ids in order, or a list template (`List`, `Column`, `Row`). */
  children?: string[] | A2uiChildListTemplate
  action?: A2uiAction
  /** Catalog properties, validated against the catalog on the agent side. */
  [prop: string]: unknown
}

/**
 * A dynamic list: repeat `componentId` once per item of the array at `path`
 * (JSON Pointer into the data model), each repeat seeing that item as its
 * local scope (`{"@path": "name"}` = `"/guests/0/name"`).
 */
export interface A2uiChildListTemplate {
  path: A2uiPointer
  componentId: string
}

export interface A2uiCreateSurfaceMessage {
  version: A2uiVersion
  createSurface: {
    surfaceId: string
    catalogId?: string
    /** Ask the renderer to attach the full data model to every outbound message. */
    sendDataModel?: boolean
    /** v1.0 lets a surface be created populated — one message, no follow-up. */
    components?: A2uiComponent[]
    dataModel?: Record<string, unknown>
  }
}

export interface A2uiUpdateComponentsMessage {
  version: A2uiVersion
  updateComponents: {
    surfaceId: string
    /** Flat adjacency list; an id that already exists replaces its definition. */
    components: A2uiComponent[]
  }
}

export interface A2uiUpdateDataModelMessage {
  version: A2uiVersion
  updateDataModel: {
    surfaceId: string
    /** Omitted or `/` replaces the whole model; otherwise upsert at this pointer. */
    path?: A2uiPointer
    /** `null` deletes the key at `path` (v1.0). */
    value?: unknown
  }
}

export interface A2uiDeleteSurfaceMessage {
  version: A2uiVersion
  deleteSurface: { surfaceId: string }
}

/** Agent → renderer. The only messages a surface is built from. */
export type A2uiMessage =
  | A2uiCreateSurfaceMessage
  | A2uiUpdateComponentsMessage
  | A2uiUpdateDataModelMessage
  | A2uiDeleteSurfaceMessage

/** Renderer → agent, sent when a component with `action.event` is triggered. */
export interface A2uiActionMessage {
  version: A2uiVersion
  action: {
    /** The `action.event.name` the component declared. */
    name: string
    surfaceId: string
    sourceComponentId: string
    /** ISO 8601, stamped by the renderer. */
    timestamp: string
    /** `action.event.context` with every binding resolved against the data model. */
    context: Record<string, unknown>
  }
}

/** One rendered surface: its component table and its data model. */
export interface A2uiSurfaceState {
  surfaceId: string
  catalogId: string | null
  components: Record<string, A2uiComponent>
  dataModel: Record<string, unknown>
}

/** Every surface live in one rendering context (a chat thread, usually). */
export type A2uiSurfaces = Record<string, A2uiSurfaceState>

/** Whether a value from the wire is shaped like one of the four agent messages. */
export function isA2uiMessage(value: unknown): value is A2uiMessage {
  if (value === null || typeof value !== 'object') return false
  const message = value as Record<string, unknown>
  if (message.version !== A2UI_VERSION) return false
  return (
    typeof message.createSurface === 'object' ||
    typeof message.updateComponents === 'object' ||
    typeof message.updateDataModel === 'object' ||
    typeof message.deleteSurface === 'object'
  )
}

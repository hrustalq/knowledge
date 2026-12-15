/**
 * What the renderer gives its nodes, by injection.
 *
 * Components take props from the surface (resolved before they are passed) and
 * everything ambient from here — the live surface they read, the registry that
 * says which Vue component draws which catalog name, how to write a data model
 * path back, and how to render a list of child refs. A container never imports
 * the renderer: it asks for `A2UI_CHILDREN` and adds no edge to the graph.
 */
import type { Component, ComputedRef, InjectionKey, VNode } from 'vue'
import { inject } from 'vue'
import type { A2uiActionMessage, A2uiSurfaceState } from '@knowledge/a2ui/protocol'
import type { A2uiChildRef } from '@knowledge/a2ui/surface'

/** Catalog component name → the Vue component that draws it. */
export type A2uiComponentRegistry = Record<string, Component>

export interface A2uiRenderContext {
  /** The surface being drawn, live: an input edit replaces it. */
  surface: ComputedRef<A2uiSurfaceState>
  /** Catalog component name → the Vue component that draws it. */
  registry: ComputedRef<A2uiComponentRegistry>
  /** BCP 47 tag the catalog functions format with. */
  locale: ComputedRef<string>
  /** Two-way binding: a bound input wrote its path. */
  setValue: (path: string, value: unknown) => void
  /** An `action.event` fired — the host sends the message to the agent. */
  emitAction: (message: A2uiActionMessage) => void
}

export const A2UI_CONTEXT: InjectionKey<A2uiRenderContext> = Symbol('a2ui:context')

/** Renders child refs to nodes — provided by the surface, so no component imports the node. */
export type A2uiRenderNodes = (refs: A2uiChildRef[]) => VNode[]

export const A2UI_RENDER: InjectionKey<A2uiRenderNodes> = Symbol('a2ui:render')

/** The surface context of the component being set up; throws outside a surface. */
export function useA2ui(): A2uiRenderContext {
  const context = inject(A2UI_CONTEXT)
  if (!context) throw new Error('@knowledge/a2ui: a component rendered outside <A2uiSurface>')
  return context
}

export function useA2uiRender(): A2uiRenderNodes {
  const render = inject(A2UI_RENDER)
  if (!render) throw new Error('@knowledge/a2ui: a component rendered outside <A2uiSurface>')
  return render
}

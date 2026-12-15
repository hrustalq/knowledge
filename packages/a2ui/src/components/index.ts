/**
 * The Vue half of @knowledge/a2ui: a renderer and the catalog's components.
 * Imported by Vite only — nothing here may be reached from `@knowledge/a2ui`
 * itself, which Node loads.
 */
export { default as A2uiSurface } from './A2uiSurface.vue'
export { useA2ui, type A2uiComponentRegistry, type A2uiRenderContext } from './injection'
export { basicA2uiComponents } from './registry'

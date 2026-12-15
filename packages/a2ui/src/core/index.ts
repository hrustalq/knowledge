/**
 * @knowledge/a2ui — the A2UI protocol for AI sessions, as one buildless
 * package with two doors:
 *
 *   @knowledge/a2ui             this entry: protocol types, catalog, the
 *                               surface engine, the compiler and the skill
 *                               prompt. Zero npm dependencies, no `.vue`
 *                               reachable from here — the API imports it and
 *                               Node type-strips it from source.
 *   @knowledge/a2ui/components  the Vue renderer and the catalog's components.
 *                               Vite only.
 */
export {
  A2UI_VERSION,
  isA2uiMessage,
  type A2uiAction,
  type A2uiActionMessage,
  type A2uiBinding,
  type A2uiChildListTemplate,
  type A2uiComponent,
  type A2uiCreateSurfaceMessage,
  type A2uiDeleteSurfaceMessage,
  type A2uiDynamic,
  type A2uiEventAction,
  type A2uiFunctionAction,
  type A2uiFunctionCall,
  type A2uiMessage,
  type A2uiPointer,
  type A2uiSurfaceState,
  type A2uiSurfaces,
  type A2uiUpdateComponentsMessage,
  type A2uiUpdateDataModelMessage,
  type A2uiVersion,
} from '@knowledge/a2ui/protocol'

export {
  getAtPointer,
  pointerSegments,
  setAtPointer,
} from '@knowledge/a2ui/pointer'

export {
  A2UI_FUNCTION_NAMES,
  A2UI_LOCAL_ACTIONS,
  evaluateFunction,
  hasFunction,
  resolveDynamic,
  resolvePath,
  type A2uiResolveContext,
  type A2uiValidationResult,
} from '@knowledge/a2ui/functions'

export {
  A2UI_CONTAINER_PROPS,
  KNOWLEDGE_A2UI_CATALOG_ID,
  knowledgeCatalog,
  type A2uiCatalog,
  type A2uiComponentSpec,
  type A2uiFunctionSpec,
  type A2uiPropSpec,
  type A2uiPropType,
} from '@knowledge/a2ui/catalog'

export {
  applyMessage,
  applyMessages,
  boundPath,
  componentAction,
  emptySurface,
  eventActionMessage,
  resolveChildren,
  resolveComponentProps,
  setSurfaceValue,
  type A2uiChildRef,
} from '@knowledge/a2ui/surface'

export {
  validateComponents,
  type A2uiValidateOptions,
  type A2uiValidationIssue,
} from '@knowledge/a2ui/validate'

export {
  A2uiCompileError,
  compileAgentTurn,
  stripA2uiBlocks,
  type A2uiCompileOptions,
  type CompiledA2uiTurn,
} from '@knowledge/a2ui/compile'

export { catalogInstructions, type A2uiSkillOptions } from '@knowledge/a2ui/skill'

/**
 * Validate what the model wrote against the catalog.
 *
 * The agent side runs this before a surface leaves the server: a component
 * name the renderer does not have, a required prop missing, a `variant` the
 * design system does not offer, a property the catalog never declared, a
 * child pointing at an id that is not in the surface — all refused here, with
 * the model's own ids in the message so the turn can be retried with a
 * correction instead of rendering an empty box.
 */
import type { A2uiComponent, A2uiChildListTemplate } from '@knowledge/a2ui/protocol'
import type { A2uiCatalog, A2uiPropSpec } from '@knowledge/a2ui/catalog'

export interface A2uiValidationIssue {
  /** The offending component's id, or its position when it has none. */
  componentId: string
  message: string
}

export interface A2uiValidateOptions {
  /** A freshly created surface needs a component with id `root` — the entry the renderer mounts. */
  requireRoot?: boolean
  /** Ids already defined on the surface (a later `updateComponents` may refer to them). */
  knownIds?: Iterable<string>
}

/** The protocol's own keys — every other key on a component must be a catalog property. */
const STRUCTURAL_KEYS = new Set(['id', 'component', 'child', 'children', 'action'])

type Reporter = (componentId: string, message: string) => void

/** A component's id, or its position in the list when it has none. */
function labelOf(component: A2uiComponent, position: number): string {
  return typeof component?.id === 'string' && component.id ? component.id : `#${position}`
}

/**
 * Validate a batch of component definitions. Every id they define joins
 * `options.knownIds` for the reference pass, so a component may name a sibling
 * declared later in the same list.
 */
export function validateComponents(
  components: readonly A2uiComponent[],
  catalog: A2uiCatalog,
  options: A2uiValidateOptions = {},
): A2uiValidationIssue[] {
  const issues: A2uiValidationIssue[] = []
  const report: Reporter = (componentId, message) => {
    issues.push({ componentId, message })
  }
  const ids = new Set<string>(options.knownIds ?? [])
  const seen = new Set<string>()

  for (const [position, component] of components.entries()) {
    checkComponent(component, position, catalog, ids, seen, report)
  }
  for (const component of components) {
    checkLinks(component, ids, report)
  }
  if (options.requireRoot && !ids.has('root')) {
    report('root', 'a surface needs a component with id "root"')
  }
  return issues
}

function checkComponent(
  component: A2uiComponent,
  position: number,
  catalog: A2uiCatalog,
  ids: Set<string>,
  seen: Set<string>,
  report: Reporter,
): void {
  const label = labelOf(component, position)
  if (component === null || typeof component !== 'object') {
    report(label, 'is not an object')
    return
  }
  if (typeof component.id !== 'string' || !component.id) report(label, 'has no id')
  else if (seen.has(component.id)) report(label, `duplicate id "${component.id}"`)
  else {
    seen.add(component.id)
    ids.add(component.id)
  }
  if (typeof component.component !== 'string' || !component.component) {
    report(label, 'has no component name')
    return
  }
  const spec = catalog.components[component.component]
  if (!spec) {
    report(label, `unknown component "${component.component}" — the catalog has: ${Object.keys(catalog.components).join(', ')}`)
    return
  }
  checkProps(label, component, spec.props, report)
  for (const key of Object.keys(component)) {
    if (STRUCTURAL_KEYS.has(key) || key in spec.props) continue
    // The catalog is closed: an undeclared property is refused here, not
    // silently dropped by a renderer that would not know what to do with it.
    report(label, `${component.component} has no property "${key}"`)
  }
}

function checkProps(
  label: string,
  component: A2uiComponent,
  props: Record<string, A2uiPropSpec>,
  report: Reporter,
): void {
  for (const [name, prop] of Object.entries(props)) {
    const value = component[name]
    if (value === undefined || value === null) {
      if (prop.required) report(label, `${component.component} needs "${name}"`)
      continue
    }
    checkPropValue(label, component.component, name, prop, value, report)
  }
}

function checkPropValue(
  label: string,
  componentName: string,
  name: string,
  prop: A2uiPropSpec,
  value: unknown,
  report: Reporter,
): void {
  // A binding (`@path`, `@call`) resolves at render time to whatever the data
  // model holds, so it satisfies any prop the catalog declares.
  if (isBinding(value)) return
  if (prop.children) return
  if (!typeMatches(prop.type, value)) {
    report(label, `${componentName}.${name} should be ${prop.type}`)
    return
  }
  if (prop.values && typeof value === 'string' && !prop.values.includes(value)) {
    report(label, `${componentName}.${name} must be one of ${prop.values.join(', ')}`)
  }
}

function isBinding(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  return '@path' in value || '@call' in value
}

function typeMatches(type: A2uiPropSpec['type'], value: unknown): boolean {
  if (type === 'any') return true
  if (type === 'array') return Array.isArray(value)
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value)
  return typeof value === type
}

/** Child links and a button's action — the references a component makes to the rest of the surface. */
function checkLinks(component: A2uiComponent, ids: Set<string>, report: Reporter): void {
  if (component === null || typeof component !== 'object') return
  const label = typeof component.id === 'string' && component.id ? component.id : '?'
  if (typeof component.child === 'string' && !ids.has(component.child)) {
    report(label, `child "${component.child}" is not in the surface`)
  }
  checkChildList(label, component.children, ids, report)
  if (component.component === 'Button') checkAction(label, component.action, report)
}

function checkChildList(
  label: string,
  children: A2uiComponent['children'],
  ids: Set<string>,
  report: Reporter,
): void {
  if (Array.isArray(children)) {
    for (const id of children) {
      if (typeof id !== 'string') report(label, 'children must be component ids')
      else if (!ids.has(id)) report(label, `child "${id}" is not in the surface`)
    }
    return
  }
  if (!children || typeof children !== 'object') return
  const template = children as Partial<A2uiChildListTemplate>
  if (typeof template.path !== 'string') report(label, 'children template needs a "path"')
  if (typeof template.componentId !== 'string' || !ids.has(template.componentId)) {
    report(label, `children template names "${String(template.componentId)}", which is not in the surface`)
  }
}

function checkAction(label: string, action: unknown, report: Reporter): void {
  if (action === undefined || action === null) return
  if (typeof action !== 'object') {
    report(label, 'Button.action must be an object')
    return
  }
  const typed = action as Record<string, unknown>
  const event = asRecord(typed.event)
  if (event) {
    if (typeof event.name !== 'string' || !event.name) report(label, 'action.event needs a name')
    return
  }
  const call = asRecord(typed.functionCall)
  if (call) {
    if (typeof call.call !== 'string' || !call.call) report(label, 'action.functionCall needs a call')
    return
  }
  report(label, 'Button.action is neither event nor functionCall')
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

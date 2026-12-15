/**
 * The prompt, generated from the catalog.
 *
 * A2UI's own agent SDK derives its skill text from `catalog.json` for the same
 * reason: the model can only be trusted to emit the components the renderer
 * has, so the list of them must not be a second hand-written copy that drifts.
 * Change the catalog and the model is told the new thing on the next turn.
 */
import type { A2uiCatalog, A2uiComponentSpec, A2uiPropSpec } from '@knowledge/a2ui/catalog'

export interface A2uiSkillOptions {
  /** The surface id this turn writes to (the thread's), so follow-ups update it in place. */
  surfaceId?: string
}

/** The system-prompt block that teaches the model A2UI. */
export function catalogInstructions(catalog: A2uiCatalog, options: A2uiSkillOptions = {}): string {
  const surfaceId = options.surfaceId ?? '<a short id, e.g. the thread id>'
  const components = Object.values(catalog.components).map(signature).join('\n')
  const functions = Object.values(catalog.functions)
    .map((fn) => `- ${fn.name} → ${fn.returns} — ${fn.description}`)
    .join('\n')
  return `## Interactive surfaces (A2UI)

When a form, a comparison, a choice or a live view of results would answer better than prose alone, add one interactive surface to your reply. Your prose is still the answer; the surface is the part the person can act on.

Wrap it in <a2ui>…</a2ui> holding A2UI v1.0 JSON:

<a2ui>
{"version":"1.0","createSurface":{"surfaceId":"${surfaceId}","catalogId":"${catalog.catalogId}","dataModel":{},"components":[{"id":"root","component":"Text","text":"…"}]}}
</a2ui>

Rules:
- A surface needs a component with id "root"; every other component is reached from it by \`child\` (one id) or \`children\` (ids in order).
- Component ids are short, unique strings within the surface ("title", "form", "submit").
- Data lives in \`dataModel\` and components bind to it with \`{"@path":"/items/0/title"}\` instead of repeating values. An input bound to a path updates it as the person types.
- A list repeats a template: \`"children": {"path":"/items","componentId":"row"}\`; inside \`row\`, \`{"@path":"title"}\` is that item's field and \`{"@call":"@index"}\` its position.
- Functions evaluate inside props: \`{"@call":"formatDate","args":{"value":{"@path":"/at"},"format":"MMM dd, yyyy"}}\`.
- A Button's \`action\` is either \`{"event":{"name":"confirm","context":{"id":{"@path":"/picked"}}}}\` — sent back to you as the next turn, so you can answer and update the same surface with \`updateComponents\` or \`updateDataModel\` — or \`{"functionCall":{"call":"openUrl","args":{"url":"…"}}}\`.
- To change a surface that is already on screen, send \`updateComponents\` / \`updateDataModel\` with the same \`surfaceId\`; a new \`createSurface\` replaces it.
- Only the components below, only data your tools actually returned, no HTML, and never describe the block in prose.
- Any other JSON format, unknown component or missing required prop rejects the whole block.

### Components
${components}

### Functions
${functions}`
}

function signature(spec: A2uiComponentSpec): string {
  const props = Object.entries(spec.props)
    .filter(([name]) => name !== 'child' && name !== 'children')
    .map(([name, prop]) => `${name}${prop.required ? '' : '?'}${values(prop)}`)
  const links = spec.props.children ? 'children*' : spec.props.child ? 'child*' : ''
  const all = [links, ...props].filter(Boolean).join(', ')
  return `- **${spec.name}**(${all}) — ${spec.description}`
}

function values(prop: A2uiPropSpec): string {
  return prop.values ? `:${prop.values.join('|')}` : ''
}

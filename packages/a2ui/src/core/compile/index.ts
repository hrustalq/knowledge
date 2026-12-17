/**
 * Turn the model's answer into validated wire messages.
 *
 * The model writes ordinary prose and, where an interactive view helps, one
 * `<a2ui>…</a2ui>` block holding A2UI JSON. This splits the two, normalises
 * the shorthands (a bare component list, a `{components, dataModel}` object)
 * into v1.0 messages, and validates every surface against the catalog — so a
 * malformed block fails the turn with an issue list instead of reaching a
 * client that would draw nothing.
 */
import {
  A2UI_VERSION,
  type A2uiComponent,
  type A2uiCreateSurfaceMessage,
  type A2uiMessage,
} from '@knowledge/a2ui/protocol'
import { knowledgeCatalog, type A2uiCatalog } from '@knowledge/a2ui/catalog'
import { validateComponents } from '@knowledge/a2ui/validate'

// The end of a delta (or a stopped answer) hides the rest of an open block.
// Only an actual closing tag in group 2 makes the body eligible to compile.
const BLOCK = /<a2ui(?:\s[^>]*)?>([\s\S]*?)(<\/a2ui>|$)/g
/** Hold a possible opener until the next delta disambiguates it from ordinary prose. */
const PARTIAL_OPEN = /(?:<|<a|<a2|<a2u|<a2ui(?:\s[^>]*)?)$/

export interface A2uiCompileOptions {
  /** The surface id this turn owns — the thread's, so a follow-up turn updates the same surface. */
  surfaceId: string
  catalog?: A2uiCatalog
  /** Replaces the catalog's own id in the message, when the deployment serves it elsewhere. */
  catalogId?: string
}

export interface CompiledA2uiTurn {
  /** The answer with every `<a2ui>` block removed — what the transcript shows as prose. */
  prose: string
  /** Validated agent-to-renderer messages, in the order the blocks appeared. */
  messages: A2uiMessage[]
}

/** The model emitted a surface the catalog refuses. `issues` is written to be sent back to it. */
export class A2uiCompileError extends Error {
  readonly issues: string[]

  constructor(issues: string[]) {
    super(`A2UI output rejected: ${issues.join('; ')}`)
    this.name = 'A2uiCompileError'
    this.issues = issues
  }
}

/** Split a model answer into prose and validated messages. Throws {@link A2uiCompileError}. */
export function compileAgentTurn(output: string, options: A2uiCompileOptions): CompiledA2uiTurn {
  const catalog = options.catalog ?? knowledgeCatalog
  const blocks: string[] = []
  let prose = ''
  let cursor = 0
  for (const match of output.matchAll(BLOCK)) {
    const start = match.index ?? 0
    prose += output.slice(cursor, start)
    if (match[2]) blocks.push(match[1])
    cursor = start + match[0].length
  }
  prose += output.slice(cursor)

  const messages: A2uiMessage[] = []
  const issues: string[] = []
  /** Ids already defined per surface, so a later message may point at them. */
  const known = new Map<string, Set<string>>()

  for (const [position, body] of blocks.entries()) {
    let parsed: unknown
    try {
      parsed = JSON.parse(body.trim())
    } catch (error) {
      issues.push(`block ${position + 1}: not JSON (${(error as Error).message})`)
      continue
    }
    const entries = Array.isArray(parsed) ? parsed : [parsed]
    for (const entry of entries) {
      const compiled = compileEntry(entry, position + 1, options, catalog, known, issues)
      messages.push(...compiled)
    }
  }

  if (issues.length > 0) throw new A2uiCompileError(issues)
  return { prose: normalizeProse(prose), messages }
}

/**
 * The answer with every `<a2ui>` block removed, valid or not.
 *
 * The fallback when a block is refused: the prose is still the answer, and a
 * transcript that showed the raw JSON that failed would be worse than one that
 * shows only what the model said in words. The live pane uses the same rule on
 * the streamed text, where a block has not finished arriving yet.
 */
export function stripA2uiBlocks(output: string, options: { streaming?: boolean } = {}): string {
  const prose = output.replace(BLOCK, '')
  return normalizeProse(options.streaming ? prose.replace(PARTIAL_OPEN, '') : prose)
}

function normalizeProse(prose: string): string {
  return prose.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function compileEntry(
  entry: unknown,
  block: number,
  options: A2uiCompileOptions,
  catalog: A2uiCatalog,
  known: Map<string, Set<string>>,
  issues: string[],
): A2uiMessage[] {
  if (entry === null || typeof entry !== 'object') {
    issues.push(`block ${block}: expected an object`)
    return []
  }
  const record = entry as Record<string, unknown>
  if ('createSurface' in record) return compileCreateSurface(record, block, options, catalog, known, issues)
  if ('updateComponents' in record) return compileUpdateComponents(record, block, options, catalog, known, issues)
  if ('updateDataModel' in record) return compileUpdateDataModel(record, block, options, issues)
  if ('deleteSurface' in record) return compileDeleteSurface(record, options)

  // Shorthands the model reaches for: a surface payload, or a bare list of components.
  if (Array.isArray(entry)) {
    return [createSurface(options, catalog, entry as A2uiComponent[])].flatMap((message) =>
      recordIssues(message, block, catalog, known, issues),
    )
  }
  if (Array.isArray(record.components)) {
    const message = createSurface(
      options,
      catalog,
      record.components as A2uiComponent[],
      isRecord(record.dataModel) ? record.dataModel : undefined,
    )
    return recordIssues(message, block, catalog, known, issues)
  }
  issues.push(`block ${block}: not an A2UI message`)
  return []
}

function createSurface(
  options: A2uiCompileOptions,
  catalog: A2uiCatalog,
  components: A2uiComponent[],
  dataModel?: Record<string, unknown>,
): A2uiCreateSurfaceMessage {
  const message: A2uiCreateSurfaceMessage = {
    version: A2UI_VERSION,
    createSurface: {
      surfaceId: options.surfaceId,
      catalogId: options.catalogId ?? catalog.catalogId,
      components,
    },
  }
  if (dataModel) message.createSurface.dataModel = dataModel
  return message
}

function compileCreateSurface(
  record: Record<string, unknown>,
  block: number,
  options: A2uiCompileOptions,
  catalog: A2uiCatalog,
  known: Map<string, Set<string>>,
  issues: string[],
): A2uiMessage[] {
  const body = isRecord(record.createSurface) ? record.createSurface : {}
  const message: A2uiCreateSurfaceMessage = {
    version: A2UI_VERSION,
    createSurface: {
      surfaceId: typeof body.surfaceId === 'string' && body.surfaceId ? body.surfaceId : options.surfaceId,
      catalogId: typeof body.catalogId === 'string' ? body.catalogId : (options.catalogId ?? catalog.catalogId),
      components: Array.isArray(body.components) ? (body.components as A2uiComponent[]) : [],
    },
  }
  if (isRecord(body.dataModel)) message.createSurface.dataModel = body.dataModel
  return recordIssues(message, block, catalog, known, issues)
}

function compileUpdateComponents(
  record: Record<string, unknown>,
  block: number,
  options: A2uiCompileOptions,
  catalog: A2uiCatalog,
  known: Map<string, Set<string>>,
  issues: string[],
): A2uiMessage[] {
  const body = isRecord(record.updateComponents) ? record.updateComponents : {}
  const surfaceId = typeof body.surfaceId === 'string' && body.surfaceId ? body.surfaceId : options.surfaceId
  const components = Array.isArray(body.components) ? (body.components as A2uiComponent[]) : []
  const message: A2uiMessage = {
    version: A2UI_VERSION,
    updateComponents: { surfaceId, components },
  }
  return recordIssues(message, block, catalog, known, issues)
}

function compileUpdateDataModel(
  record: Record<string, unknown>,
  block: number,
  options: A2uiCompileOptions,
  issues: string[],
): A2uiMessage[] {
  const body = isRecord(record.updateDataModel) ? record.updateDataModel : {}
  const surfaceId = typeof body.surfaceId === 'string' && body.surfaceId ? body.surfaceId : options.surfaceId
  if (body.path !== undefined && typeof body.path !== 'string') {
    issues.push(`block ${block}: updateDataModel.path must be a JSON Pointer string`)
    return []
  }
  return [
    {
      version: A2UI_VERSION,
      updateDataModel: { surfaceId, path: body.path as string | undefined, value: body.value },
    },
  ]
}

function compileDeleteSurface(record: Record<string, unknown>, options: A2uiCompileOptions): A2uiMessage[] {
  const body = isRecord(record.deleteSurface) ? record.deleteSurface : {}
  const surfaceId = typeof body.surfaceId === 'string' && body.surfaceId ? body.surfaceId : options.surfaceId
  return [{ version: A2UI_VERSION, deleteSurface: { surfaceId } }]
}

/** Validate one message and record its ids; drops it when the catalog refuses it. */
function recordIssues(
  message: A2uiCreateSurfaceMessage | A2uiMessage,
  block: number,
  catalog: A2uiCatalog,
  known: Map<string, Set<string>>,
  issues: string[],
): A2uiMessage[] {
  if ('createSurface' in message) {
    const { surfaceId, components = [] } = message.createSurface
    const found = validateComponents(components, catalog, { requireRoot: true })
    issues.push(...found.map((issue) => `block ${block}: ${issue.componentId}: ${issue.message}`))
    known.set(surfaceId, new Set(components.map((component) => component.id)))
    return found.length > 0 ? [] : [message]
  }
  if ('updateComponents' in message) {
    const { surfaceId, components } = message.updateComponents
    const prior = known.get(surfaceId) ?? new Set<string>()
    const found = validateComponents(components, catalog, { knownIds: prior })
    issues.push(...found.map((issue) => `block ${block}: ${issue.componentId}: ${issue.message}`))
    for (const component of components) prior.add(component.id)
    known.set(surfaceId, prior)
    return found.length > 0 ? [] : [message]
  }
  return [message]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

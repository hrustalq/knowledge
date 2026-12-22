/**
 * Shapes and pure helpers shared by the canvas, the control panel and the
 * pages that mount them. Kept out of the component so the projection rules --
 * which are the interesting part -- can be read without wading through a
 * renderer.
 */
import { WORKSPACE_GRAPH_MAX_EDGES, type DocumentGraphEdge, type WorkspaceGraphNode, type WorkspaceGraphResponse } from '@knowledge/contracts'

export interface GraphNodeInput {
  id: string
  kind: 'document' | 'entity'
  label: string
  category?: string
  entityType?: string
  status?: string | null
  /** Optional: recomputed after filtering anyway, so callers may omit it. */
  degree?: number
  /** Entity hops from a root, when the source was a neighbourhood query. */
  distance?: number
  /** Documents only: the community the atlas put the page in (#81). */
  community?: string
}

/**
 * How an edge differs from now when the graph shows a past point with its
 * changes (#81): `ended` was true then and is not now, `added` is true now and
 * was not then. Absent on an edge that holds at both points.
 */
export type EdgeChange = 'ended' | 'added'

export type GraphEdgeInput = Pick<DocumentGraphEdge, 'from' | 'to' | 'type' | 'extractor' | 'confidence'> & {
  change?: EdgeChange
}

export type PageLinks = WorkspaceGraphResponse['pageLinks']

interface Connection {
  forward: boolean
  reverse: boolean
  shared: { entity: string; fromTags: string[]; toTags: string[] }[]
}

type ProjectedEdge = Omit<GraphEdgeInput, 'confidence'> & { connection?: Connection }

export interface GraphPair {
  pageLinks?: PageLinks
  truncated?: boolean
  nodes: GraphNodeInput[]
  edges: GraphEdgeInput[]
}

export interface GraphOptions {
  showEntities: boolean
  showLinks: boolean
  showShared: boolean
  /** Off hides pages nothing links to. They are the reason to look, so: on. */
  showOrphans: boolean
  /** Off leaves only frontmatter/explicit/curated facts — the deterministic set. */
  showInferred: boolean
  /** Entity types (and 'document') the legend has switched off. */
  hidden: string[]
  repel: number
  linkDistance: number
  /** Zoom past which every label is drawn. Below it, only the loud ones. */
  labelZoom: number
  /** #81: fill pages by their community instead of the one structural ink. */
  colorByCommunity: boolean
}

export const DEFAULT_OPTIONS: GraphOptions = {
  showEntities: true,
  showLinks: true,
  showShared: false,
  showOrphans: true,
  showInferred: true,
  hidden: [],
  repel: 1,
  linkDistance: 1,
  labelZoom: 0.62,
  colorByCommunity: false,
}

/**
 * The legend/filter key for a node.
 *
 * Pages get a reserved key rather than `'document'`, because `entityType` is
 * free text the extractor writes and this workspace really does contain
 * entities typed `document` — sharing a key would have hidden every page the
 * moment someone switched that entity group off.
 */
export const PAGES_GROUP = '__pages'
export const groupOf = (n: GraphNodeInput) => (n.kind === 'document' ? PAGES_GROUP : (n.entityType ?? 'entity'))

export interface Projection {
  nodes: GraphNodeInput[]
  edges: ProjectedEdge[]
  truncated: boolean
  counts: Record<string, number>
  orphanCount: number
}

// Each pair is drawn once. Tags always belong to a page and its entity,
// never to the other page at the far end of the line.
function documentEdges(links: PageLinks, facts: GraphEdgeInput[]) {
  const pairs = new Map<string, ProjectedEdge & { connection: Connection }>()
  let truncated = false
  function pair(a: string, b: string) {
    const [from, to] = a < b ? [a, b] : [b, a]
    const key = `${from} ${to}`
    let edge = pairs.get(key)
    if (!edge) {
      if (pairs.size >= WORKSPACE_GRAPH_MAX_EDGES) {
        truncated = true
        return
      }
      edge = { from, to, type: 'SHARES', extractor: 'derived', connection: { forward: false, reverse: false, shared: [] } }
      pairs.set(key, edge)
    }
    return edge
  }
  for (const { from, to } of links) {
    const edge = pair(from, to)
    if (!edge) continue
    edge.type = 'LINKS_TO'
    edge.connection[from === edge.from ? 'forward' : 'reverse'] = true
  }

  const byEntity = new Map<string, Map<string, Set<string>>>()
  for (const { from, to, type } of facts) {
    const pages = byEntity.get(to) ?? new Map<string, Set<string>>()
    const tags = pages.get(from) ?? new Set<string>()
    pages.set(from, tags.add(type))
    byEntity.set(to, pages)
  }
  for (const [entity, pages] of byEntity) {
    if (pages.size > 12) continue
    const ids = [...pages.keys()].sort()
    for (const [i, from] of ids.entries()) {
      for (const to of ids.slice(i + 1)) {
        pair(from, to)?.connection.shared.push({ entity, fromTags: [...pages.get(from)!], toTags: [...pages.get(to)!] })
      }
    }
  }
  return { edges: [...pairs.values()], truncated }
}

export function project(nodes: GraphNodeInput[], edges: GraphEdgeInput[], opts: GraphOptions, pageLinks?: PageLinks): Projection {
  const counts: Record<string, number> = Object.create(null)
  const hidden = new Set(opts.hidden)
  const visible = new Map<string, GraphNodeInput['kind']>()
  for (const n of nodes) {
    const group = groupOf(n)
    counts[group] = (counts[group] ?? 0) + 1
    if (!hidden.has(group)) visible.set(n.id, n.kind)
  }
  let outNodes = nodes.filter((n) => visible.has(n.id) && (opts.showEntities || n.kind === 'document'))
  const facts = edges.filter((e) => (opts.showInferred || e.extractor !== 'inferred') && visible.has(e.from) && visible.has(e.to))
  const { edges: kept, truncated } = opts.showEntities
    ? { edges: facts, truncated: false }
    : documentEdges(
        opts.showLinks && pageLinks ? pageLinks.filter((e) => e.from !== e.to && visible.get(e.from) === 'document' && visible.get(e.to) === 'document') : [],
        opts.showShared || !pageLinks ? facts.filter((e) => visible.get(e.from) === 'document' && visible.get(e.to) === 'entity') : [],
      )

  const degree = new Map<string, number>()
  for (const e of kept) {
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1)
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1)
  }
  const orphanCount = outNodes.filter((n) => !degree.get(n.id)).length
  if (!opts.showOrphans) outNodes = outNodes.filter((n) => degree.get(n.id))

  return {
    nodes: outNodes.map((n) => ({ ...n, degree: degree.get(n.id) ?? 0 })),
    edges: kept,
    truncated,
    counts,
    orphanCount,
  }
}

/** Node radius in world units. Degree is the hierarchy; scale is how it reads. */
export function radiusOf(n: GraphNodeInput, isRoot: boolean): number {
  const d = n.degree ?? 0
  if (n.kind === 'document') {
    // sqrt keeps a 40-link hub from dwarfing a 4-link page by ten times.
    const r = 5.5 + Math.sqrt(d) * 2.6
    return isRoot ? Math.max(r, 11) * 1.25 : Math.min(r, 21)
  }
  return Math.min(3 + Math.sqrt(d) * 1.5, 10)
}

export function toGraphNodes(nodes: WorkspaceGraphNode[]): GraphNodeInput[] {
  return nodes.map((n) => ({
    id: n.id,
    kind: n.kind,
    label: n.label,
    category: n.category,
    entityType: n.entityType,
    status: n.status ?? null,
    degree: n.degree,
    ...(n.community ? { community: n.community } : {}),
  }))
}

/**
 * The graph at a past point, overlaid with what changed since (#81): every
 * edge of `past`, those `now` no longer has marked `ended`, plus every edge
 * only `now` has, marked `added` — with the nodes it needs. An edge is its
 * (from, type, to); provenance changing under the same claim is not a change.
 */
export function diffSince(past: GraphPair, now: GraphPair): GraphPair {
  const key = (e: GraphEdgeInput) => `${e.from}\u0000${e.type}\u0000${e.to}`
  const pastKeys = new Set(past.edges.map(key))
  const nowKeys = new Set(now.edges.map(key))
  const edges: GraphEdgeInput[] = [
    ...past.edges.map((e) => (nowKeys.has(key(e)) ? e : { ...e, change: 'ended' as const })),
    ...now.edges.filter((e) => !pastKeys.has(key(e))).map((e) => ({ ...e, change: 'added' as const })),
  ]
  const nodes = new Map(past.nodes.map((n) => [n.id, n]))
  const nowById = new Map(now.nodes.map((n) => [n.id, n]))
  for (const e of edges) {
    if (e.change !== 'added') continue
    for (const id of [e.from, e.to]) {
      const n = nowById.get(id)
      if (n && !nodes.has(id)) nodes.set(id, n)
    }
  }
  return { nodes: [...nodes.values()], edges, truncated: past.truncated || now.truncated }
}

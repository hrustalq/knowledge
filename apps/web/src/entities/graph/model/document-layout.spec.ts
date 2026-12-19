import { describe, expect, it } from 'vitest'
import { islands, packIslands } from './document-layout'
import { DEFAULT_OPTIONS, diffSince, project, type Projection } from './graph-model'

const doc = (id: string) => ({ id, kind: 'document' as const, label: id })
const entity = (id: string) => ({ id, kind: 'entity' as const, label: id, entityType: id })
const fact = (from: string, to: string, type = 'DESCRIBES', extractor = 'explicit') => ({ from, to, type, extractor, confidence: 1 })
const link = (from: string, to: string) => ({ from, to })
const nodes = [...'ABCDE'].map(doc)
const all = [...nodes, entity('Billing'), entity('Orders')]
const facts = [
  fact('B', 'Billing', 'DEPENDS_ON'), fact('A', 'Billing'), fact('A', 'Billing'), fact('B', 'Billing', 'IMPLEMENTS'),
  fact('A', 'Orders'), fact('B', 'Orders', 'RELATED_TO', 'inferred'),
]
const links = [link('A', 'B'), link('A', 'B'), link('B', 'A'), link('C', 'D')]
const options = { ...DEFAULT_OPTIONS, showEntities: false }

function layout(graph: Projection) {
  const points = graph.nodes.map(({ id }) => ({ id, x: 0, y: 0 }))
  const adjacency = new Map(points.map(({ id }) => [id, new Set<string>()]))
  for (const { from, to } of graph.edges) {
    adjacency.get(from)!.add(to)
    adjacency.get(to)!.add(from)
  }
  packIslands(points, adjacency, 2)
  return islands(points, adjacency)
}

describe('document islands', () => {
  it('draws one line per pair, retaining direction and deduplicated facts for each source', () => {
    const graph = project(all, facts, { ...options, showShared: true }, links)
    expect(graph.edges).toHaveLength(2)
    expect(graph.edges[0]?.connection).toEqual({
      forward: true, reverse: true,
      shared: [
        { entity: 'Billing', fromTags: ['DESCRIBES'], toTags: ['DEPENDS_ON', 'IMPLEMENTS'] },
        { entity: 'Orders', fromTags: ['DESCRIBES'], toTags: ['RELATED_TO'] },
      ],
    })
    expect(graph.edges[1]?.connection).toEqual({ forward: true, reverse: false, shared: [] })
    expect(graph.nodes.map((n) => n.degree)).toEqual([1, 1, 1, 1, 0])
    const groups = layout(graph)
    expect(groups.map((g) => g.map((n) => n.id))).toEqual([['A', 'B'], ['C', 'D'], ['E']])
    for (const a of groups.flat()) for (const b of groups.flat()) {
      if (a !== b) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(60)
    }
  })

  it('recomputes islands with independent direct, shared, inferred, legend and orphan filters', () => {
    const shared = { ...options, showLinks: false, showShared: true, showInferred: false }
    const graph = project(all, facts, shared, links)
    expect(graph.edges[0]?.connection).toMatchObject({ forward: false, reverse: false, shared: [{ entity: 'Billing' }] })
    expect(layout(graph).map((g) => g.length)).toEqual([2, 1, 1, 1])
    expect(graph.orphanCount).toBe(3)
    expect(project(all, facts, { ...shared, hidden: ['Billing'] }, links).orphanCount).toBe(5)
    expect(project(all, facts, { ...shared, showOrphans: false }, links).nodes.map((n) => n.id)).toEqual(['A', 'B'])
    expect(project(all, facts, options, links).edges[0]?.connection?.shared).toEqual([])
    expect(project(all, facts, DEFAULT_OPTIONS, links).edges).toEqual(facts)
    expect(project(all, facts, options, [link('C', 'A')]).edges[0]?.connection?.reverse).toBe(true)
    expect(project(all, facts, options, [link('A', 'hidden')]).edges).toEqual([])
  })

  it('drops hubs over 12 pages and bounds a dense projection', () => {
    const pages = Array.from({ length: 800 }, (_, i) => doc(String(i)))
    const opts = { ...options, showShared: true }
    expect(project([...pages, entity('hub')], pages.map((p) => fact(p.id, 'hub')), opts, []).edges).toEqual([])
    const entities = Array.from({ length: 67 }, (_, i) => entity('e' + i))
    const graph = project([...pages, ...entities], pages.map((p, i) => fact(p.id, 'e' + Math.floor(i / 12))), opts, [])
    expect(graph.edges).toHaveLength(4000)
    expect(graph.truncated).toBe(true)
  })

  it('never introduces page links into a historical comparison', () => {
    const past = { nodes: all, edges: facts }
    const diff = diffSince(past, { ...past, pageLinks: links, truncated: true })
    expect(diff.pageLinks).toBeUndefined()
    expect(diff.truncated).toBe(true)
  })
})

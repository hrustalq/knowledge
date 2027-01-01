import type { WorkGraphEdge, WorkGraphNode, WorkGraphResponse } from '@knowledge/contracts'

export interface WorkTreeItem {
  index: number
  node: WorkGraphNode
  edges: { edge: WorkGraphEdge; incoming: boolean }[]
  reference: boolean
  children: WorkTreeItem[]
}

/** Discovery order gives each node one parent. Group both directions and show other paths as leaves. */
export function workTree({ nodes, edges }: WorkGraphResponse): WorkTreeItem | undefined {
  if (!nodes.length) return
  const root: WorkTreeItem = { index: 0, node: nodes[0]!, edges: [], reference: false, children: [] }
  const seen = new Map([[0, root]])
  for (const edge of edges) {
    const incoming = edge.from > edge.to
    const parent = seen.get(incoming ? edge.to : edge.from)
    const index = incoming ? edge.from : edge.to
    const node = nodes[index]
    if (!node || !parent) continue
    let item = parent.children.find(child => child.index === index)
    if (!item) {
      item = { index, node, edges: [], reference: seen.has(index), children: [] }
      parent.children.push(item)
      if (!item.reference) seen.set(index, item)
    }
    item.edges.push({ edge, incoming })
  }
  return root
}

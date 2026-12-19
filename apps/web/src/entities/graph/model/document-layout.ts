type Point = { id: string; x: number; y: number }

/** Walk the renderer's symmetric adjacency once. Direction only affects paint. */
export function islands(nodes: Point[], adjacency: Map<string, Set<string>>) {
  const remaining = new Map(nodes.map((n) => [n.id, n]))
  const groups: Point[][] = []
  for (const root of nodes) {
    if (!remaining.delete(root.id)) continue
    const group = [root]
    for (const node of group) {
      for (const id of adjacency.get(node.id) ?? []) {
        const next = remaining.get(id)
        if (!next) continue
        remaining.delete(id)
        group.push(next)
      }
    }
    groups.push(group)
  }
  return groups
}

// Place pairs horizontally. Larger islands use the force layout's golden-angle
// seed at a fixed spacing, so even dense components need no settling ticks.
export function packIslands(nodes: Point[], adjacency: Map<string, Set<string>>, aspect: number) {
  const boxes = islands(nodes, adjacency).map((group) => {
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
    for (const [i, node] of group.entries()) {
      const angle = group.length === 2 ? 0 : i * 2.399963
      const radius = group.length === 2 ? 92 * i : 66 * Math.sqrt(i)
      node.x = radius * Math.cos(angle)
      node.y = radius * Math.sin(angle)
      left = Math.min(left, node.x)
      right = Math.max(right, node.x)
      top = Math.min(top, node.y)
      bottom = Math.max(bottom, node.y)
    }
    return { group, left, top, width: right - left + 144, height: bottom - top + 108 }
  })
  boxes.sort((a, b) => b.height - a.height || b.width - a.width)
  const area = boxes.reduce((sum, box) => sum + box.width * box.height, 0)
  const rowWidth = Math.sqrt(area * aspect)
  let x = 0, y = 0, rowHeight = 0
  for (const box of boxes) {
    if (x && x + box.width > rowWidth) {
      y += rowHeight
      x = rowHeight = 0
    }
    for (const node of box.group) {
      node.x += x - box.left
      node.y += y - box.top
    }
    x += box.width
    rowHeight = Math.max(rowHeight, box.height)
  }
}

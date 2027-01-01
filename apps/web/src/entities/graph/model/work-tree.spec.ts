import { describe, expect, it } from 'vitest'
import { workTree } from './work-tree'

describe('related work tree', () => {
  it('keeps both directions under one file and closes extra paths without recursing', () => {
    const nodes = ['root', 'sibling', 'file', 'consumer'].map(title => ({
      kind: 'file' as const, title, sourceId: 'source', repository: 'repo', branch: 'main', headSha: null,
    }))
    const tree = workTree({
      nodes, truncated: false, notices: [],
      edges: [
        { from: 1, to: 0, relation: 'imports' }, { from: 0, to: 2, relation: 'imports' },
        { from: 3, to: 1, relation: 'imports' }, { from: 1, to: 3, relation: 'imports' },
        { from: 3, to: 2, relation: 'imports' },
      ],
    })!
    expect(tree.children).toHaveLength(2)
    expect(tree.children[0]?.edges[0]?.incoming).toBe(true)
    expect(tree.children[0]?.children).toMatchObject([{
      reference: false, edges: [{ incoming: true }, { incoming: false }], node: nodes[3],
    }])
    expect(tree.children[1]?.children).toMatchObject([{ reference: true, children: [], node: nodes[3] }])
  })

  it('handles a lookup with no available root', () => {
    expect(workTree({ nodes: [], edges: [], notices: ['no-index'], truncated: false })).toBeUndefined()
  })
})

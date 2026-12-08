import { describe, expect, it } from 'vitest'
import { crumbs, drawsExpander, nodeKey } from './namespace-tree'

describe('namespace tree model (#1687)', () => {
  it('splits a GitLab full_path into its groups, however deep', () => {
    expect(crumbs('acme/platform')).toEqual(['acme', 'platform'])
    expect(crumbs('acme/platform/docs')).toEqual(['acme', 'platform', 'docs'])
  })

  it('keeps a GitHub login or org as one crumb', () => {
    expect(crumbs('acme')).toEqual(['acme'])
  })

  it('drops empty segments instead of rendering a blank crumb', () => {
    expect(crumbs('')).toEqual([])
    expect(crumbs('/')).toEqual([])
    expect(crumbs('/acme//platform/')).toEqual(['acme', 'platform'])
    expect(crumbs(' acme / ')).toEqual(['acme'])
  })

  it('keys a root row by its id and a child by its level as well', () => {
    expect(nodeKey(null, 'acme')).toBe('acme')
    expect(nodeKey('acme', 'acme/platform')).toBe('acme/acme/platform')
  })

  it('gives the same id under two parents two identities', () => {
    expect(nodeKey('acme', 'shared')).not.toBe(nodeKey('other', 'shared'))
  })

  it('draws an expander only where upstream proved children', () => {
    expect(drawsExpander({ hasChildren: true })).toBe(true)
    expect(drawsExpander({ hasChildren: false })).toBe(false)
  })
})

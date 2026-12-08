import { describe, expect, it } from 'vitest'
import type { ConnectorScopeSummary } from '@knowledge/contracts'
import {
  canCreateScope,
  isScopeRunActive,
  neverSyncedChildren,
  parseGlobs,
  previewNames,
  scopeMembershipKey,
  scopeMembershipOf,
  scopeTypeOf,
  type ScopeMembership,
} from './repository-scope'

const membership: ScopeMembership = {
  kind: 'codebase',
  scopeType: 'group',
  externalId: 'acme/platform',
  recursive: true,
  include: ['acme/platform/**'],
  exclude: ['**/archive/**'],
  includeArchived: false,
  includeForks: true,
}

describe('repository scope model (#1690)', () => {
  it('maps a GitLab group and subgroup onto one scopeType and keeps a GitHub account kind', () => {
    expect(scopeTypeOf({ type: 'group' })).toBe('group')
    expect(scopeTypeOf({ type: 'subgroup' })).toBe('group')
    expect(scopeTypeOf({ type: 'org' })).toBe('org')
    expect(scopeTypeOf({ type: 'user' })).toBe('user')
  })

  it('parses one glob per line, trimming, dropping blanks and collapsing duplicates', () => {
    expect(parseGlobs('  acme/** \n\n**/archive/**\nacme/**\n   \n')).toEqual(['acme/**', '**/archive/**'])
  })

  it('keeps an empty textarea as no globs at all', () => {
    expect(parseGlobs('')).toEqual([])
    expect(parseGlobs('\n \n\t')).toEqual([])
  })

  it('fingerprints the membership, insensitive to glob order', () => {
    // Two globs on each side, listed in opposite orders: a single-element list
    // would pass whether or not the fingerprint sorts.
    const unordered: ScopeMembership = { ...membership, include: ['acme/platform/**', 'acme/shared/**'], exclude: ['**/archive/**', '**/legacy/**'] }
    const reordered: ScopeMembership = { ...unordered, include: ['acme/shared/**', 'acme/platform/**'], exclude: ['**/legacy/**', '**/archive/**'] }
    expect(scopeMembershipKey(unordered)).not.toBe(scopeMembershipKey(membership))
    expect(scopeMembershipKey(reordered)).toBe(scopeMembershipKey(unordered))
  })

  it('fingerprints every membership field', () => {
    const base = scopeMembershipKey(membership)
    expect(scopeMembershipKey({ ...membership, kind: 'markdown-git' })).not.toBe(base)
    expect(scopeMembershipKey({ ...membership, scopeType: 'org' })).not.toBe(base)
    expect(scopeMembershipKey({ ...membership, externalId: 'acme' })).not.toBe(base)
    expect(scopeMembershipKey({ ...membership, recursive: false })).not.toBe(base)
    expect(scopeMembershipKey({ ...membership, include: [] })).not.toBe(base)
    expect(scopeMembershipKey({ ...membership, exclude: [] })).not.toBe(base)
    expect(scopeMembershipKey({ ...membership, includeArchived: true })).not.toBe(base)
    expect(scopeMembershipKey({ ...membership, includeForks: false })).not.toBe(base)
  })

  it('reads a stored scope as the membership its own key was made from', () => {
    const scope = {
      kind: 'codebase',
      scopeType: 'group',
      externalId: 'acme/platform',
      recursive: true,
      include: ['acme/platform/**'],
      exclude: ['**/archive/**'],
      includeArchived: false,
      includeForks: true,
    } as Pick<
      ConnectorScopeSummary,
      'kind' | 'scopeType' | 'externalId' | 'recursive' | 'include' | 'exclude' | 'includeArchived' | 'includeForks'
    >
    expect(scopeMembershipOf(scope)).toEqual(membership)
    expect(scopeMembershipKey(scopeMembershipOf(scope))).toBe(scopeMembershipKey(membership))
  })

  describe('canCreateScope', () => {
    const preview = { overCap: false, error: null }

    it('requires a project, a preview and a matching key', () => {
      expect(canCreateScope({ projectId: '', currentKey: 'k', previewedKey: 'k', preview })).toBe(false)
      expect(canCreateScope({ projectId: 'p', currentKey: 'k', previewedKey: null, preview })).toBe(false)
      expect(canCreateScope({ projectId: 'p', currentKey: 'k2', previewedKey: 'k', preview })).toBe(false)
      expect(canCreateScope({ projectId: 'p', currentKey: 'k', previewedKey: 'k', preview: null })).toBe(false)
      expect(canCreateScope({ projectId: 'p', currentKey: 'k', previewedKey: 'k', preview })).toBe(true)
    })

    it('refuses an over-cap answer or the server’s error', () => {
      expect(canCreateScope({ projectId: 'p', currentKey: 'k', previewedKey: 'k', preview: { overCap: true, error: 'Too many' } })).toBe(false)
      expect(canCreateScope({ projectId: 'p', currentKey: 'k', previewedKey: 'k', preview: { overCap: false, error: 'read:org' } })).toBe(false)
    })

    it('allows a namespace that matched nothing: the gate reads the refusal, not the size', () => {
      // The gate never reads `matched` — only `overCap` and the server's error — so
      // an empty namespace is enabled by construction; previewNames is what shows it empty.
      expect(canCreateScope({ projectId: 'p', currentKey: 'k', previewedKey: 'k', preview })).toBe(true)
      expect(previewNames({ matched: 0, resources: [] })).toEqual({ names: [], more: 0 })
    })

    it('needs no preview for an edit whose membership did not change', () => {
      expect(canCreateScope({ projectId: 'p', currentKey: 'k', previewedKey: null, baseKey: 'k', preview: null })).toBe(true)
    })

    it('needs a matching preview once an edit changes the membership', () => {
      expect(canCreateScope({ projectId: 'p', currentKey: 'k2', previewedKey: null, baseKey: 'k', preview: null })).toBe(false)
      expect(canCreateScope({ projectId: 'p', currentKey: 'k2', previewedKey: 'k2', baseKey: 'k', preview })).toBe(true)
    })
  })

  it('treats only queued and running as in flight', () => {
    expect(isScopeRunActive({ status: 'queued' })).toBe(true)
    expect(isScopeRunActive({ status: 'running' })).toBe(true)
    expect(isScopeRunActive({ status: 'succeeded' })).toBe(false)
    expect(isScopeRunActive({ status: 'failed' })).toBe(false)
    expect(isScopeRunActive(null)).toBe(false)
    expect(isScopeRunActive(undefined)).toBe(false)
  })

  it('picks this scope’s never-synced children and nobody else’s', () => {
    const rows = [
      { id: 'mine', scopeId: 's1', lastSyncedAt: null },
      { id: 'synced', scopeId: 's1', lastSyncedAt: '2026-12-01T10:00:00.000Z' },
      { id: 'other-scope', scopeId: 's2', lastSyncedAt: null },
      { id: 'hand-linked', scopeId: null, lastSyncedAt: null },
    ]
    expect(neverSyncedChildren(rows, 's1').map((row) => row.id)).toEqual(['mine'])
  })

  it('names ten repositories at most and counts the rest against matched', () => {
    const resources = Array.from({ length: 28 }, (_, i) => ({
      id: `acme/repo-${i}`,
      label: `acme/repo-${i}`,
      description: null,
      namespace: 'acme',
      private: false,
      defaultBranch: 'main',
      updatedAt: null,
      url: null,
      config: {},
    }))
    const full = previewNames({ matched: 28, resources })
    expect(full.names).toHaveLength(10)
    expect(full.names[0]).toBe('acme/repo-0')
    expect(full.more).toBe(18)

    const small = previewNames({ matched: 5, resources: resources.slice(0, 5) })
    expect(small.names).toHaveLength(5)
    expect(small.more).toBe(0)
  })
})

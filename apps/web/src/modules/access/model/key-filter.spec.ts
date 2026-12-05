import { describe, expect, it } from 'vitest'
import type { ApiKeyInfo } from '@knowledge/contracts'
import { KEY_SEARCH_THRESHOLD, createKeySearch, keySearchText, needsKeySearch, type KeyNameResolver } from './key-filter'

const key = (overrides: Partial<ApiKeyInfo>): ApiKeyInfo => ({
  id: 'k',
  name: 'Key',
  prefix: 'kn_00000000',
  scope: 'read',
  workspaceId: null,
  projectIds: null,
  toolsets: null,
  oauth: false,
  install: false,
  expiresAt: null,
  lastUsedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
})

/** The page's resolvers: a store answer, or the id prefix the badge falls back to. */
const names: KeyNameResolver = {
  workspaceName: (id) => ({ ws_platform: 'Platform', ws_design: 'Design studio' })[id] ?? id.slice(0, 8),
  projectName: (id) => ({ pr_atlas: 'Atlas', pr_mercury: 'Mercury' })[id] ?? id.slice(0, 8),
}

const deploy = key({
  id: 'k-deploy',
  name: 'Deploy laptop',
  prefix: 'kn_1a2b3c4d',
  // A capture key, so the scope word below would match if scope were a field.
  scope: 'capture',
  workspaceId: 'ws_platform',
  projectIds: ['pr_atlas'],
})
const design = key({
  id: 'k-design',
  name: 'Design reviewer',
  prefix: 'kn_9f8e7d6c',
  workspaceId: 'ws_design',
  projectIds: ['pr_mercury'],
})
const global = key({ id: 'k-global', name: 'Lint runner', prefix: 'kn_ffee0011' })
const all = [deploy, design, global]
const search = (query: string) => createKeySearch(all, names)(query).map((k) => k.id)

describe('API-key list search (#1600)', () => {
  it('renders the field only above the threshold of eight', () => {
    expect(KEY_SEARCH_THRESHOLD).toBe(8)
    expect(needsKeySearch(8)).toBe(false)
    expect(needsKeySearch(9)).toBe(true)
  })

  it('finds a key by name, prefix, workspace and pinned project, ignoring case and padding', () => {
    expect(search('deploy')).toEqual(['k-deploy'])
    expect(search('  DEPLOY  ')).toEqual(['k-deploy'])
    expect(search('1A2B')).toEqual(['k-deploy'])
    expect(search('platform')).toEqual(['k-deploy'])
    expect(search('atlas')).toEqual(['k-deploy'])
    expect(search('studio')).toEqual(['k-design'])
    expect(search('mercury')).toEqual(['k-design'])
  })

  it('requires every word of a multi-word query to match the same row', () => {
    expect(search('deploy atlas')).toEqual(['k-deploy'])
    expect(search('deploy mercury')).toEqual([])
  })

  it('does not search fields the row never shows', () => {
    // Scope, expiry and the creation date are on the wire, not on the row.
    expect(search('capture')).toEqual([])
    expect(search('2026')).toEqual([])
  })

  it('answers every key, in the given order, for a blank query', () => {
    expect(search('')).toEqual(['k-deploy', 'k-design', 'k-global'])
    expect(search('   ')).toEqual(['k-deploy', 'k-design', 'k-global'])
  })

  it('answers nothing when no row matches', () => {
    expect(search('kubernetes')).toEqual([])
  })

  it('joins exactly the words the row displays', () => {
    expect(keySearchText(global, names)).toBe('Lint runner kn_ffee0011')
    expect(keySearchText(deploy, names)).toBe('Deploy laptop kn_1a2b3c4d Platform Atlas')
  })
})

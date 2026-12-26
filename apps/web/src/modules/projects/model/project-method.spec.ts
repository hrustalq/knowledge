import { describe, expect, it } from 'vitest'
import type { BlueprintEntry, CapabilityAvailability, OnboardingRecommendationsResponse } from '@knowledge/contracts'
import { projectStarts, suggestStart } from './project-method'

const advice: OnboardingRecommendationsResponse = {
  workspaceId: 'acme', projectId: null, version: 1, blocked: [], rejected: [], deferred: [], conflicts: [],
  suggestions: [{ capabilityId: 'search', action: 'setup', reason: { source: 'methodology', methodology: 'discovery' } }],
}
const capabilities: CapabilityAvailability[] = [
  { capabilityId: 'project-blueprints', status: 'enabled', reason: null, blockedBy: null, hidden: false, actions: ['setup'] },
  { capabilityId: 'page-writing', status: 'missing-prerequisite', reason: 'project', blockedBy: null, hidden: false, actions: ['create-project'] },
  { capabilityId: 'file-import', status: 'missing-prerequisite', reason: 'project', blockedBy: null, hidden: false, actions: ['create-project'] },
]

function entry(key: string, builtIn = false): BlueprintEntry {
  return {
    key, builtIn, enabled: true, id: builtIn ? null : key, version: 1,
    blueprint: { name: { en: key }, tree: [{ title: { en: 'Start' } }] },
  }
}

const entries = [entry('discovery', true), entry('construction', true), entry('team'), entry('blank', true)]
const choices = projectStarts(capabilities, entries, false)

describe('project starting points', () => {
  it('uses working style ahead of saved and ranked preferences and never scaffolds a Blank override', () => {
    expect(suggestStart(choices, undefined, capabilities, advice).choice?.key).toBe('discovery')
    expect(suggestStart(choices, undefined, capabilities, advice, 'team').choice?.key).toBe('team')
    for (const style of ['discovery', 'construction', 'custom', 'import', 'freeform'] as const) {
      const result = suggestStart(choices, style, capabilities, advice, 'Construction')
      expect(result.reason).toBe(style)
      expect(result.choice?.key).toBe(style === 'custom' ? 'team' : style)
    }
    expect(choices.filter(c => c.key === 'blank')).toEqual([{ kind: 'blank', key: 'blank' }])
  })

  it('checks the exact setup and create actions and rejects stale or disabled entries', () => {
    const disabled = { ...entry('disabled'), enabled: false }
    const filtered = projectStarts(capabilities, [disabled, entry('team')], false)
    expect(filtered.map(c => c.key)).toEqual(['team', 'freeform', 'import', 'blank'])
    expect(suggestStart(filtered, 'construction', capabilities, advice).reason).toBe('unavailable')
    expect(projectStarts(capabilities.map(c => ({ ...c, actions: ['learn'] })), entries, true)).toEqual([])
    expect(projectStarts(capabilities.map(c => ({ ...c, status: 'denied' })), entries, true)).toEqual([])
  })

  it('checks blocked recommendation actions even when the capability read still allows creation', () => {
    const blocked: CapabilityAvailability[] = [
      { ...capabilities[0]!, status: 'denied', actions: ['learn'] },
      capabilities[1]!,
      { ...capabilities[2]!, actions: ['select-project'] },
    ]
    expect(projectStarts(capabilities, entries, true, blocked).map(c => c.key)).toEqual(['freeform', 'blank'])
  })

  it('respects personal suppression without revoking explicit access or requiring optional Git', () => {
    const hide: OnboardingRecommendationsResponse = { ...advice, rejected: ['project-blueprints'], deferred: ['file-import'] }
    expect(suggestStart(choices, 'discovery', capabilities, hide).choice?.kind).toBe('freeform')
    expect(suggestStart(choices, 'import', capabilities, hide).choice?.kind).toBe('freeform')
    expect(choices.some(c => c.key === 'import')).toBe(true)
    expect(suggestStart(choices, 'construction', capabilities, { ...advice, rejected: ['git-remote'] }).choice?.key).toBe('construction')
    expect(suggestStart(choices, 'custom', capabilities.map(c => ({ ...c, hidden: true })), advice).choice?.kind).toBe('blank')
  })

  it('only requires admin for copying a styleguide, never for linking a methodology', () => {
    const copy = entry('copy')
    copy.blueprint.conventions = { styleguide: { rules: [] } }
    const link = entry('link')
    link.blueprint.conventions = copy.blueprint.conventions
    link.blueprint.levels = [{ key: 'start', name: { en: 'Start' }, templateRefs: [] }]
    const offered = (admin: boolean) => projectStarts(capabilities, [copy, link], admin).map(c => c.key)
    expect(offered(false)).toEqual(['link', 'freeform', 'import', 'blank'])
    expect(offered(true)).toContain('copy')
  })
})

import { describe, expect, it } from 'vitest'
import {
  CONNECTOR_PIPELINE_VERSION,
  type ConnectorPipeline,
  type ConnectorPluginSummary,
} from '@knowledge/contracts'
import {
  draftFromPipeline,
  isNewerVersion,
  newestApprovedVersion,
  pipelineError,
  pluginFitsSlot,
  validateDraft,
} from './pipeline-editor'

const stored: ConnectorPipeline = {
  version: CONNECTOR_PIPELINE_VERSION,
  parsers: [
    { id: 'knowledge.repo-map', version: 1, config: { maxModules: 12 } },
    { id: 'knowledge.wiki', version: 1, config: {} },
    { id: 'acme.terraform-docs', version: '1.2.0', config: { strict: 'on' } },
  ],
  builders: [{ id: 'knowledge.path-mentions', version: 1, config: { ignore: ['**/generated/**'] } }],
}

function plugin(pluginId: string, version: string, kind: 'parser' | 'builder' | 'both' = 'parser', status: 'approved' | 'disabled' = 'approved'): ConnectorPluginSummary {
  return {
    id: `${pluginId}@${version}`,
    pluginId,
    version,
    kind,
    manifest: {
      id: pluginId,
      version,
      kind,
      apiVersion: 1,
      entry: 'index.js',
      config: [{ key: 'strict', label: 'Strict', kind: 'text', required: false }],
      capabilities: { units: true },
      description: 'A repository plugin',
    },
    checksum: 'a'.repeat(64),
    source: 'repo',
    sourceRepo: 'https://github.com/acme/repo',
    sourceCommit: 'b'.repeat(40),
    sizeBytes: 128,
    status,
    approvedBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    disabledAt: status === 'disabled' ? '2026-01-02T00:00:00.000Z' : null,
  }
}

describe('pipeline editor round-trip', () => {
  it('a pipeline opened and saved unchanged is the same document', () => {
    const draft = draftFromPipeline(stored)
    const result = validateDraft(draft)
    expect(result).toEqual({ ok: true, pipeline: stored })
  })

  it('editing the draft does not mutate the pipeline it opened from', () => {
    const draft = draftFromPipeline(stored)
    draft.parsers[0]!.config.maxModules = 99
    draft.parsers.push({ id: 'knowledge.changelog', version: 1, config: {} })
    expect(stored.parsers).toHaveLength(3)
    expect(stored.parsers[0]!.config.maxModules).toBe(12)
  })

  it('a required parser left out is refused with its id', () => {
    const draft = draftFromPipeline(stored)
    draft.parsers = draft.parsers.filter((parser) => parser.id !== 'knowledge.repo-map')
    const result = validateDraft(draft)
    expect(result).toEqual({ ok: false, reason: 'pipeline-missing-required:knowledge.repo-map' })
  })

  it('an unknown built-in version is refused before save', () => {
    const draft = draftFromPipeline(stored)
    draft.parsers[1]!.version = 2
    const result = validateDraft(draft)
    expect(result).toEqual({ ok: false, reason: 'pipeline-unknown-version:knowledge.wiki@2' })
  })

  it('a plugin version that is not a strict triple is refused', () => {
    const draft = draftFromPipeline(stored)
    draft.builders.push({ id: 'acme.paths', version: 'v1.0', config: {} })
    const result = validateDraft(draft)
    expect(result).toEqual({ ok: false, reason: 'pipeline-plugin-version:acme.paths' })
  })
})

describe('pipeline reason mapping', () => {
  it('maps an unknown built-in version to the parser row it names', () => {
    expect(pipelineError('pipeline-unknown-version:knowledge.wiki@2')).toEqual({
      key: 'unknownVersion',
      slot: 'parsers',
      id: 'knowledge.wiki',
      params: { id: 'knowledge.wiki', version: '2' },
    })
  })

  it('maps an unknown builder version to the builder row it names', () => {
    expect(pipelineError('pipeline-unknown-builder-version:knowledge.path-mentions@3')).toEqual({
      key: 'unknownBuilderVersion',
      slot: 'builders',
      id: 'knowledge.path-mentions',
      params: { id: 'knowledge.path-mentions', version: '3' },
    })
  })

  it('maps every id-carrying reason to the id it names', () => {
    for (const [reason, slot, id] of [
      ['pipeline-invalid-config:knowledge.repo-map', 'parsers', 'knowledge.repo-map'],
      ['pipeline-unknown-parser:acme.nope', 'parsers', 'acme.nope'],
      ['pipeline-duplicate-parser:knowledge.wiki', 'parsers', 'knowledge.wiki'],
      ['pipeline-missing-required:knowledge.repo-map', 'parsers', 'knowledge.repo-map'],
      ['pipeline-invalid-builder-config:knowledge.path-mentions', 'builders', 'knowledge.path-mentions'],
      ['pipeline-unknown-builder:acme.nope', 'builders', 'acme.nope'],
      ['pipeline-duplicate-builder:knowledge.path-mentions', 'builders', 'knowledge.path-mentions'],
    ] as const) {
      const mapped = pipelineError(reason)
      expect(mapped.slot).toBe(slot)
      expect(mapped.id).toBe(id)
      expect(mapped.params.id).toBe(id)
    }
  })

  it('maps a top-level reason with no row to a form-level message', () => {
    expect(pipelineError('pipeline-unknown-key:pipeline')).toEqual({
      key: 'unknownKey',
      slot: null,
      id: null,
      params: { key: 'pipeline' },
    })
    expect(pipelineError('pipeline-empty').slot).toBe('parsers')
    expect(pipelineError('pipeline-empty').id).toBeNull()
    expect(pipelineError('pipeline-builders-not-array').slot).toBe('builders')
    expect(pipelineError('pipeline-plugin-version:acme.foo')).toMatchObject({
      key: 'pluginVersion',
      id: 'acme.foo',
    })
  })

  it('keeps an unrecognised reason rather than swallowing it', () => {
    expect(pipelineError('pipeline-future-reason')).toEqual({
      key: 'unknown',
      slot: null,
      id: null,
      params: { reason: 'pipeline-future-reason' },
    })
  })
})

describe('plugin options', () => {
  it('compares strict triples numerically', () => {
    expect(isNewerVersion('1.10.0', '1.9.0')).toBe(true)
    expect(isNewerVersion('1.9.0', '1.10.0')).toBe(false)
    expect(isNewerVersion('2.0.0', '2.0.0')).toBe(false)
  })

  it('picks the newest approved version above the selected one', () => {
    const plugins = [plugin('acme.foo', '1.0.0'), plugin('acme.foo', '1.2.0'), plugin('acme.foo', '2.0.0', 'parser', 'disabled')]
    expect(newestApprovedVersion(plugins, 'acme.foo', '1.0.0')).toBe('1.2.0')
    expect(newestApprovedVersion(plugins, 'acme.foo', '1.2.0')).toBeNull()
    expect(newestApprovedVersion(plugins, 'acme.other', '1.0.0')).toBeNull()
  })

  it('offers a plugin only in the slot its kind fits and nobody disabled it', () => {
    const parser = plugin('acme.foo', '1.0.0', 'parser')
    const both = plugin('acme.bar', '1.0.0', 'both')
    const disabled = plugin('acme.baz', '1.0.0', 'parser', 'disabled')
    expect(pluginFitsSlot(parser, 'parsers')).toBe(true)
    expect(pluginFitsSlot(parser, 'builders')).toBe(false)
    expect(pluginFitsSlot(both, 'builders')).toBe(true)
    expect(pluginFitsSlot(disabled, 'parsers')).toBe(false)
  })
})

import { describe, expect, it } from 'vitest'
import { createI18n } from 'vue-i18n'
import {
  CONNECTOR_PIPELINE_VERSION,
  pipelineFromConfig,
  type ConnectorPipeline,
  type ConnectorScopeSummary,
  type ConnectorSummary,
} from '@knowledge/contracts'
import en from '@/shared/i18n/messages/en.json'
import ru from '@/shared/i18n/messages/ru.json'
import { draftFromPipeline, validateDraft } from '../model/pipeline-editor'
import { overriddenChildren, scopeTemplateDraft, scopeTemplateOf, templateEntries } from '../model/repository-scope'

/**
 * The scope's pipeline template (#1738) proven where the DOM cannot reach it:
 * `vitest.config.ts` stubs `.vue`, so the form and the card's decisions live in
 * the model and this spec pins the round-trip and the apply counts.
 */

const stored: ConnectorPipeline = {
  version: CONNECTOR_PIPELINE_VERSION,
  parsers: [
    { id: 'knowledge.repo-map', version: 1, config: { maxModules: 12 } },
    { id: 'knowledge.imports', version: 1, config: {} },
  ],
  builders: [{ id: 'knowledge.component-usage', version: 1, config: {} }],
}

function scopeWith(pipeline: Record<string, unknown> | null): Pick<ConnectorScopeSummary, 'pipeline'> {
  return { pipeline: pipeline as Record<string, unknown> | null }
}

function child(scopeId: string | null, pipelineInherited: boolean): Pick<ConnectorSummary, 'scopeId' | 'pipelineInherited'> {
  return { scopeId, pipelineInherited }
}

describe('scope pipeline template round-trip', () => {
  it('a stored template opens in the editor and saves unchanged', () => {
    const draft = draftFromPipeline(scopeTemplateDraft(scopeWith(stored as unknown as Record<string, unknown>)))
    expect(validateDraft(draft)).toEqual({ ok: true, pipeline: stored })
  })

  it('a scope with no template opens on the legacy derivation a fresh child runs', () => {
    const opened = scopeTemplateDraft(scopeWith(null))
    expect(opened).toEqual(pipelineFromConfig({}))
    expect(validateDraft(draftFromPipeline(opened))).toEqual({ ok: true, pipeline: pipelineFromConfig({}) })
  })

  it('an unset scope reads as no template, not a default', () => {
    expect(scopeTemplateOf(scopeWith(null))).toBeNull()
    expect(scopeTemplateDraft(undefined)).toEqual(pipelineFromConfig({}))
  })

  it('summarises parsers and builders as id@version labels', () => {
    expect(templateEntries(stored)).toEqual({
      parsers: ['knowledge.repo-map@1', 'knowledge.imports@1'],
      builders: ['knowledge.component-usage@1'],
    })
  })
})

describe('apply to children without an override', () => {
  it('counts only this scope’s children that chose their own pipeline', () => {
    const connectors = [
      child('scope-1', false),
      child('scope-1', true),
      child('scope-1', false),
      child('scope-2', false),
      child(null, false),
    ]
    expect(overriddenChildren(connectors, 'scope-1')).toHaveLength(2)
  })

  const locales = [
    ['en', en],
    ['ru', ru],
  ] as const

  it.each(locales)('the apply toast names both counts in %s', (locale, messages) => {
    const t = createI18n({ legacy: false, locale, missingWarn: false, messages: { [locale]: messages } }).global.t
    const text = t('connectors.scopes.pipelineApplied', { updated: 7, skipped: 2 })
    expect(text).toContain('7')
    expect(text).toContain('2')
    expect(text).not.toContain('{')
  })

  it.each(locales)('the template summary pluralises its counts in %s', (locale, messages) => {
    const t = createI18n({ legacy: false, locale, missingWarn: false, messages: { [locale]: messages } }).global.t
    expect(t('connectors.scopes.templateParsers', { count: 4 }, 4)).toContain('4')
    expect(t('connectors.scopes.templateBuilders', { count: 0 }, 0)).not.toContain('{')
  })
})

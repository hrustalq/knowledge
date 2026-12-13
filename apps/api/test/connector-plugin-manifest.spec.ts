import { describe, expect, it } from 'vitest';
import {
  CONNECTOR_PLUGIN_API_VERSION,
  CONNECTOR_PLUGIN_ID_RE,
  CONNECTOR_PLUGIN_KINDS,
  formatConnectorPluginRef,
  isConnectorPluginId,
  validateConnectorPluginManifest,
  type ConnectorPluginManifest,
} from '@knowledge/contracts/connectors/plugins';

/**
 * The plugin manifest contract (#1710, docs/features/91 § Plugins): every
 * refusal reason `validateConnectorPluginManifest` can emit has a case here,
 * the rules a manifest must not break have their boundary cases, and one valid
 * fixture passes. The import above goes through the
 * `@knowledge/contracts/connectors/plugins` subpath on purpose — if the
 * package's export wiring were wrong, this file would not load.
 */

/** A manifest that passes every rule; each case below breaks exactly one key. */
function manifestFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'acme.terraform-docs',
    version: '1.0.0',
    kind: 'parser',
    apiVersion: CONNECTOR_PLUGIN_API_VERSION,
    entry: 'index.js',
    config: [],
    capabilities: { units: true },
    description: 'Extracts Terraform module docs into pages.',
    ...overrides,
  };
}

/** One `ConnectorConfigField`, valid apart from whatever `overrides` replaces. */
function configField(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { key: 'target', label: 'Target', kind: 'text', required: false, ...overrides };
}

describe('validateConnectorPluginManifest', () => {
  it('accepts a valid manifest and returns it as sent', () => {
    const fixture = manifestFixture();
    const result = validateConnectorPluginManifest(fixture);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The accepted manifest is the caller's own values, typed as the contract.
    const manifest: ConnectorPluginManifest = result.manifest;
    expect(manifest).toEqual(fixture);
  });

  it('refuses a value that is not a plain object', () => {
    for (const value of [null, undefined, [], 'manifest', 42, new Date()]) {
      expect(validateConnectorPluginManifest(value)).toEqual({ ok: false, reason: 'manifest-not-object' });
    }
  });

  it('refuses an unknown top-level key', () => {
    expect(validateConnectorPluginManifest(manifestFixture({ sandbox: true }))).toEqual({
      ok: false,
      reason: 'manifest-unknown-key:sandbox',
    });
  });

  it('refuses an id that is not a dotted lowercase name', () => {
    for (const id of ['Acme.docs', 'nodot', '-lead.dots', 'trail.', 'double..dot', '.hidden', 42, undefined]) {
      expect(validateConnectorPluginManifest(manifestFixture({ id }))).toEqual({
        ok: false,
        reason: 'manifest-id',
      });
    }
  });

  it('refuses an id under the reserved knowledge. prefix', () => {
    // `knowledge.foo` matches the shape; the prefix is what refuses it.
    expect(CONNECTOR_PLUGIN_ID_RE.test('knowledge.foo')).toBe(true);
    expect(validateConnectorPluginManifest(manifestFixture({ id: 'knowledge.foo' }))).toEqual({
      ok: false,
      reason: 'manifest-id-reserved',
    });
  });

  it('refuses a version that is not a strict triple', () => {
    for (const version of ['1.0.0-beta.1', '1.0.0+build.1', '1.0', 'v1.0.0', '1.0.0 ', 1, undefined]) {
      expect(validateConnectorPluginManifest(manifestFixture({ version }))).toEqual({
        ok: false,
        reason: 'manifest-version',
      });
    }
  });

  it('refuses a kind outside the catalogue', () => {
    for (const kind of ['script', 'Parser', 'both-parser', 42, undefined]) {
      expect(validateConnectorPluginManifest(manifestFixture({ kind }))).toEqual({
        ok: false,
        reason: 'manifest-kind',
      });
    }
    expect([...CONNECTOR_PLUGIN_KINDS]).toEqual(['parser', 'builder', 'both']);
  });

  it('refuses an apiVersion that is not the host version, coerced or not', () => {
    for (const apiVersion of [0, 2, '1', undefined]) {
      expect(validateConnectorPluginManifest(manifestFixture({ apiVersion }))).toEqual({
        ok: false,
        reason: 'manifest-api-version',
      });
    }
  });

  it('refuses an entry that is not a single .js file name', () => {
    for (const entry of ['sub/index.js', '..\\index.js', '../x.js', 'x.ts', 'x', '', undefined]) {
      expect(validateConnectorPluginManifest(manifestFixture({ entry }))).toEqual({
        ok: false,
        reason: 'manifest-entry',
      });
    }
  });

  it('refuses a description that is missing, not a string, or over 500 characters', () => {
    for (const description of [undefined, 42, 'x'.repeat(501)]) {
      expect(validateConnectorPluginManifest(manifestFixture({ description }))).toEqual({
        ok: false,
        reason: 'manifest-description',
      });
    }
    // The bound is inclusive: exactly 500 characters is a valid description.
    expect(validateConnectorPluginManifest(manifestFixture({ description: 'x'.repeat(500) })).ok).toBe(true);
  });

  it('refuses a config that is missing or not an array', () => {
    for (const config of [undefined, {}, 'fields', 42]) {
      expect(validateConnectorPluginManifest(manifestFixture({ config }))).toEqual({
        ok: false,
        reason: 'manifest-config',
      });
    }
  });

  it('refuses more than 32 config fields, and a field that breaks the type', () => {
    const fields = (count: number) => Array.from({ length: count }, (_unused, i) => configField({ key: `field${i}` }));
    expect(validateConnectorPluginManifest(manifestFixture({ config: fields(33) }))).toEqual({
      ok: false,
      reason: 'manifest-config-fields',
    });
    for (const config of [
      [42],
      [configField({ key: '' })],
      [configField({ label: 42 })],
      [configField({ kind: 'number' })],
      [configField({ required: 'yes' })],
      [configField({ placeholder: 42 })],
      [configField({ help: 42 })],
      [configField({ options: 'text' })],
      [configField({ options: [{ value: 42, label: 'x' }] })],
    ]) {
      expect(validateConnectorPluginManifest(manifestFixture({ config }))).toEqual({
        ok: false,
        reason: 'manifest-config-fields',
      });
    }
    // The bound is inclusive: exactly 32 fields is a valid config.
    expect(validateConnectorPluginManifest(manifestFixture({ config: fields(32) })).ok).toBe(true);
  });

  it('refuses a config field with an unknown key, or the same key twice', () => {
    expect(
      validateConnectorPluginManifest(manifestFixture({ config: [configField({ bogus: 1 })] })),
    ).toEqual({ ok: false, reason: 'manifest-config-key:bogus' });
    expect(
      validateConnectorPluginManifest(
        manifestFixture({ config: [configField(), configField({ label: 'Other' })] }),
      ),
    ).toEqual({ ok: false, reason: 'manifest-config-key:target' });
  });

  it('refuses capabilities that are missing, not an object, or not boolean values', () => {
    for (const capabilities of [undefined, [], 'units', 42, { units: 'yes' }, { edges: 1 }]) {
      expect(validateConnectorPluginManifest(manifestFixture({ capabilities }))).toEqual({
        ok: false,
        reason: 'manifest-capabilities',
      });
    }
  });

  it('refuses a capabilities key outside units, edges and codeIndex — model included', () => {
    expect(validateConnectorPluginManifest(manifestFixture({ capabilities: { model: true } }))).toEqual({
      ok: false,
      reason: 'manifest-capabilities-key:model',
    });
    expect(validateConnectorPluginManifest(manifestFixture({ capabilities: { units: true, sandbox: true } }))).toEqual(
      { ok: false, reason: 'manifest-capabilities-key:sandbox' },
    );
  });

  it('refuses a kind that claims a capability it cannot produce, or none at all', () => {
    // The pinned case: a parser claiming only edges.
    expect(
      validateConnectorPluginManifest(manifestFixture({ kind: 'parser', capabilities: { edges: true } })),
    ).toEqual({ ok: false, reason: 'manifest-kind-capabilities' });
    for (const value of [
      // A parser needs units or codeIndex, and may not claim edges.
      { kind: 'parser', capabilities: {} },
      { kind: 'parser', capabilities: { units: true, edges: true } },
      // A builder needs edges, and may not claim units or codeIndex.
      { kind: 'builder', capabilities: { units: true } },
      { kind: 'builder', capabilities: {} },
      { kind: 'builder', capabilities: { edges: false } },
      // `both` needs edges plus one of units/codeIndex.
      { kind: 'both', capabilities: { edges: true } },
      { kind: 'both', capabilities: { units: true } },
    ]) {
      expect(validateConnectorPluginManifest(manifestFixture(value))).toEqual({
        ok: false,
        reason: 'manifest-kind-capabilities',
      });
    }
  });

  it('accepts every kind with the capabilities it needs', () => {
    for (const capabilities of [
      { units: true },
      { codeIndex: true },
      { units: true, codeIndex: true },
    ]) {
      expect(validateConnectorPluginManifest(manifestFixture({ kind: 'parser', capabilities })).ok).toBe(true);
    }
    expect(validateConnectorPluginManifest(manifestFixture({ kind: 'builder', capabilities: { edges: true } })).ok).toBe(true);
    for (const capabilities of [
      { units: true, edges: true },
      { codeIndex: true, edges: true },
      { units: true, codeIndex: true, edges: true },
    ]) {
      expect(validateConnectorPluginManifest(manifestFixture({ kind: 'both', capabilities })).ok).toBe(true);
    }
  });

  it('accepts a full config field and keeps it as sent', () => {
    const field = configField({
      placeholder: 'eng',
      help: 'The space to read.',
      options: [
        { value: 'eng', label: 'Engineering' },
        { value: 'ops', label: 'Operations' },
      ],
      kind: 'select',
      required: true,
    });
    const result = validateConnectorPluginManifest(manifestFixture({ config: [field] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.config).toEqual([field]);
  });
});

describe('isConnectorPluginId', () => {
  it('accepts a dotted lowercase id and refuses everything else', () => {
    expect(isConnectorPluginId('acme.terraform-docs')).toBe(true);
    expect(isConnectorPluginId('a.b')).toBe(true);
    expect(isConnectorPluginId('acme.team.tools.v2')).toBe(true);
    for (const value of ['knowledge.foo', 'nodot', 'Acme.docs', '-lead.dots', 'trail.', '', 'a.', 42, null, undefined]) {
      expect(isConnectorPluginId(value)).toBe(false);
    }
  });
});

describe('formatConnectorPluginRef', () => {
  it('renders the one unambiguous id@version key', () => {
    expect(formatConnectorPluginRef('acme.terraform-docs', '1.2.3')).toBe('acme.terraform-docs@1.2.3');
  });
});
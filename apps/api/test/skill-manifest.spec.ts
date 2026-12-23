import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SkillPackageErrorCode } from '@knowledge/contracts';
import {
  isValidSkillName,
  parseSkillManifest,
  SKILL_COMPATIBILITY_MAX_LENGTH,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_FRONTMATTER_MAX_BYTES,
  SKILL_MANIFEST_WARNING_CODES,
  SKILL_MD_MAX_BYTES,
  SKILL_NAME_MAX_LENGTH,
  type ParsedSkillManifest,
  type SkillManifestResult,
} from '../src/skill-packages/skill-manifest.js';

/**
 * Acceptance spec for the SKILL.md manifest reader (#1902, milestone 17
 * "Install and reuse Agent Skills across Knowledge agents", Phase 1).
 *
 * Every refusal case builds a manifest that is otherwise valid, so the one
 * broken rule is the only reason the parser can refuse it. The happy paths
 * run against the shared release-notes fixture (#1901) and against synthetic
 * bytes for the encoding, framing, limit and inert-content rules.
 */

const FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'release-notes');
const FIXTURE_PACKAGE = 'release-notes';
const V1_SKILL_MD = join(FIXTURE_ROOT, 'v1', FIXTURE_PACKAGE, 'SKILL.md');
const V2_SKILL_MD = join(FIXTURE_ROOT, 'v2', FIXTURE_PACKAGE, 'SKILL.md');

const encoder = new TextEncoder();

function utf8(value: string): Uint8Array {
  return encoder.encode(value);
}

/** A SKILL.md with `frontmatter` between the fences and `body` after them. */
function skillMd(frontmatter: string, body = ''): string {
  return `---\n${frontmatter}---\n${body}`;
}

/** Parses `text` with the default root name matching the default declared name. */
function parse(text: string, rootName: string | null = 'sample-skill'): SkillManifestResult {
  return parseSkillManifest({ rootName, bytes: utf8(text) });
}

/** Asserts a refusal's code and stable reason, and that the reason is a non-empty string. */
function expectRefusal(result: SkillManifestResult, code: SkillPackageErrorCode, reason: string): void {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.code).toBe(code);
  expect(result.reason).toBe(reason);
}

/** Returns the manifest of an accepted result; fails the case with the refusal when it was refused. */
function expectOk(result: SkillManifestResult): ParsedSkillManifest {
  if (!result.ok) throw new Error(`expected an accepted manifest, got ${result.code} / ${result.reason}`);
  return result.manifest;
}

const VALID_NAME = 'name: sample-skill\n';
const VALID_DESCRIPTION = 'description: Helps with sample tasks.\n';
const VALID_FRONTMATTER = `${VALID_NAME}${VALID_DESCRIPTION}`;

const EXPECTED_FIXTURE_METADATA = {
  name: 'release-notes',
  description:
    'Draft a clear, grouped release note for one version from the changes that landed since the previous release.',
  license: 'MIT',
  compatibility: 'knowledge-agent-skills-1',
  metadata: { owner: 'knowledge-platform', category: 'documentation' },
  allowedTools: 'Read Write',
};

describe('parseSkillManifest — shared release-notes fixture', () => {
  const v1Bytes = readFileSync(V1_SKILL_MD);
  const v2Bytes = readFileSync(V2_SKILL_MD);

  it('accepts fixture v1 with its real folder name and keeps the exact body after the closing fence', () => {
    const result = parseSkillManifest({ rootName: FIXTURE_PACKAGE, bytes: v1Bytes });
    const manifest = expectOk(result);

    expect(manifest.metadata).toEqual(EXPECTED_FIXTURE_METADATA);
    expect(manifest.virtualRoot).toBe(FIXTURE_PACKAGE);
    expect(manifest.folderName).toBe(FIXTURE_PACKAGE);
    expect(manifest.explicitOnly).toBe(false);
    expect(manifest.unknownFields).toEqual({});

    // Byte-for-byte: every byte after the fixture's closing `---\n` line, nothing trimmed or expanded.
    const closingFence = Buffer.from('\n---\n');
    const closingAt = v1Bytes.indexOf(closingFence);
    expect(closingAt).toBeGreaterThan(3);
    const expectedBodyBytes = v1Bytes.subarray(closingAt + closingFence.length);
    expect(manifest.body).toBe(expectedBodyBytes.toString('utf8'));
    expect(Buffer.from(manifest.body, 'utf8').equals(expectedBodyBytes)).toBe(true);
    expect(manifest.body.startsWith('\n# Release notes')).toBe(true);

    // Only `allowed-tools` warns: the folder name matches and no unknown key exists.
    expect(manifest.warnings.map((w) => w.code)).toEqual(['experimental-allowed-tools']);
    expect(manifest.warnings[0]).toMatchObject({ code: 'experimental-allowed-tools', field: 'allowed-tools' });
    expect(manifest.warnings[0].message).toMatch(/experimental/i);

    // The whole manifest is plain JSON data.
    expect(JSON.parse(JSON.stringify(manifest))).toEqual(manifest);
  });

  it('accepts fixture v2 identically — its SKILL.md is the same file', () => {
    expect(v2Bytes.equals(v1Bytes)).toBe(true);
    const v1 = expectOk(parseSkillManifest({ rootName: FIXTURE_PACKAGE, bytes: v1Bytes }));
    const v2 = expectOk(parseSkillManifest({ rootName: FIXTURE_PACKAGE, bytes: v2Bytes }));
    expect(v2).toEqual(v1);
  });

  it('warns folder-name-mismatch and keeps both names for provenance when the folder differs', () => {
    const manifest = expectOk(parseSkillManifest({ rootName: 'other-name', bytes: v1Bytes }));
    expect(manifest.metadata).toEqual(EXPECTED_FIXTURE_METADATA);
    expect(manifest.virtualRoot).toBe(FIXTURE_PACKAGE);
    expect(manifest.folderName).toBe('other-name');
    expect(manifest.warnings.map((w) => w.code)).toEqual(['folder-name-mismatch', 'experimental-allowed-tools']);
    expect(manifest.warnings[0].code).toBe('folder-name-mismatch');
    expect('field' in manifest.warnings[0]).toBe(false);
    expect(manifest.warnings[0].message).toContain('other-name');
    expect(manifest.warnings[0].message).toContain(FIXTURE_PACKAGE);
  });

  it('accepts a pasted SKILL.md (rootName null) with the declared name as virtual root and no mismatch warning', () => {
    const manifest = expectOk(parseSkillManifest({ rootName: null, bytes: v1Bytes }));
    expect(manifest.virtualRoot).toBe(FIXTURE_PACKAGE);
    expect(manifest.folderName).toBeNull();
    expect(manifest.warnings.map((w) => w.code)).toEqual(['experimental-allowed-tools']);
  });

  it('compares the folder name case-sensitively', () => {
    const manifest = expectOk(parseSkillManifest({ rootName: 'Release-Notes', bytes: v1Bytes }));
    expect(manifest.warnings.map((w) => w.code)).toEqual(['folder-name-mismatch', 'experimental-allowed-tools']);
  });
});

describe('parseSkillManifest — encoding, line endings and multilingual text', () => {
  it('returns the minimal valid manifest with empty defaults and no warnings', () => {
    const manifest = expectOk(parse(skillMd('name: sample-skill\ndescription: Minimal valid manifest\n')));
    expect(manifest.metadata).toEqual({
      name: 'sample-skill',
      description: 'Minimal valid manifest',
      license: null,
      compatibility: null,
      metadata: {},
      allowedTools: null,
    });
    expect(manifest.body).toBe('');
    expect(manifest.virtualRoot).toBe('sample-skill');
    expect(manifest.folderName).toBe('sample-skill');
    expect(manifest.unknownFields).toEqual({});
    expect(manifest.explicitOnly).toBe(false);
    expect(manifest.warnings).toEqual([]);
  });

  it('round-trips Cyrillic, CJK and emoji in description, metadata and body byte-for-byte', () => {
    const description = 'Черновик заметок 发布说明 🚀 — пишет черновик.';
    const body = '\n# Черновик 发布说明\n\nПривет, мир 🚀 — 你好 世界. Правки: αβγ.\n';
    const text = skillMd(
      `name: sample-skill\ndescription: ${JSON.stringify(description)}\nmetadata:\n  author: "Иван 李"\n  tag: "🚀 запуск"\n`,
      body,
    );
    const manifest = expectOk(parse(text));
    expect(manifest.metadata.description).toBe(description);
    expect(manifest.metadata.metadata).toEqual({ author: 'Иван 李', tag: '🚀 запуск' });
    expect(manifest.body).toBe(body);
    expect(Buffer.from(manifest.body, 'utf8').equals(Buffer.from(body, 'utf8'))).toBe(true);
  });

  it('accepts CRLF fences and preserves the CRLF body exactly', () => {
    const body = '\r\n# CRLF body\r\n\r\nline one\r\nline two\r\n';
    const text = `---\r\nname: sample-skill\r\ndescription: CRLF frontmatter\r\nmetadata:\r\n  owner: team\r\n---\r\n${body}`;
    const manifest = expectOk(parse(text));
    expect(manifest.metadata.name).toBe('sample-skill');
    expect(manifest.metadata.description).toBe('CRLF frontmatter');
    expect(manifest.metadata.metadata).toEqual({ owner: 'team' });
    expect(manifest.body).toBe(body);
    expect(manifest.body.includes('\n')).toBe(true);
    expect(manifest.body.split('\r\n')).toHaveLength(6);
  });

  it('preserves mixed line endings in the body without rewriting them', () => {
    const body = 'first\r\nsecond\nthird\r\n';
    const manifest = expectOk(parse(skillMd(VALID_FRONTMATTER, body)));
    expect(manifest.body).toBe(body);
  });

  it('strips a leading UTF-8 BOM before the opening fence and excludes it from the body', () => {
    const plain = expectOk(parseSkillManifest({ rootName: FIXTURE_PACKAGE, bytes: readFileSync(V1_SKILL_MD) }));
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const fixtureBytes = readFileSync(V1_SKILL_MD);
    const withBom = new Uint8Array(bom.length + fixtureBytes.length);
    withBom.set(bom);
    withBom.set(fixtureBytes, bom.length);

    const manifest = expectOk(parseSkillManifest({ rootName: FIXTURE_PACKAGE, bytes: withBom }));
    expect(manifest).toEqual(plain);
    expect(manifest.body).toBe(plain.body);
    expect(manifest.body.startsWith('\uFEFF')).toBe(false);

    // Exactly one BOM is stripped: a second one stays in front of the fence and is refused.
    const doubled = new Uint8Array([0xef, 0xbb, 0xbf, ...withBom]);
    expectRefusal(
      parseSkillManifest({ rootName: FIXTURE_PACKAGE, bytes: doubled }),
      'invalid-frontmatter',
      'frontmatter-missing',
    );
  });

  it('accepts a closing fence at end of file without a trailing newline, leaving an empty body', () => {
    const manifest = expectOk(parse('---\nname: sample-skill\ndescription: No trailing newline\n---'));
    expect(manifest.body).toBe('');
    expect(manifest.metadata.description).toBe('No trailing newline');
  });

  it('rejects bytes that are not valid UTF-8 with invalid-encoding / utf8-invalid', () => {
    const prefix = utf8(`${skillMd('name: sample-skill\ndescription: Invalid encoding\n')}`);
    const invalid = new Uint8Array([...prefix, 0xff, 0xfe]);
    expectRefusal(parseSkillManifest({ rootName: null, bytes: invalid }), 'invalid-encoding', 'utf8-invalid');

    // An invalid byte inside a frontmatter value (before the closing fence) is refused the same way.
    const invalidFrontmatter = new Uint8Array([
      ...utf8('---\nname: sample-skill\ndescription: bad '),
      0xff,
      ...utf8('\n---\nbody\n'),
    ]);
    expectRefusal(
      parseSkillManifest({ rootName: null, bytes: invalidFrontmatter }),
      'invalid-encoding',
      'utf8-invalid',
    );

    // A truncated multi-byte sequence is invalid wherever it sits: in the body, mid-file, not only at EOF.
    const truncatedBody = new Uint8Array([...utf8(skillMd(VALID_FRONTMATTER, '\n')), 0xe2, 0x82]);
    expectRefusal(
      parseSkillManifest({ rootName: null, bytes: truncatedBody }),
      'invalid-encoding',
      'utf8-invalid',
    );
    const truncatedMidFile = new Uint8Array([
      ...utf8(skillMd(VALID_FRONTMATTER, '\nfirst ')),
      0xe2,
      0x82,
      ...utf8(' trailing text\n'),
    ]);
    expectRefusal(
      parseSkillManifest({ rootName: null, bytes: truncatedMidFile }),
      'invalid-encoding',
      'utf8-invalid',
    );

    // A valid emoji (4-byte UTF-8) is of course accepted.
    const emoji = utf8(skillMd(VALID_FRONTMATTER, '\n🚀\n'));
    expect(expectOk(parseSkillManifest({ rootName: null, bytes: emoji })).body).toBe('\n🚀\n');
  });
});

describe('parseSkillManifest — frontmatter framing', () => {
  it('refuses a file without a frontmatter block', () => {
    expectRefusal(parse('# Title\n\nJust markdown.'), 'invalid-frontmatter', 'frontmatter-missing');
    expectRefusal(
      parse('\n---\nname: sample-skill\ndescription: Valid\n---\n'),
      'invalid-frontmatter',
      'frontmatter-missing',
    );
    expectRefusal(parse(''), 'invalid-frontmatter', 'frontmatter-missing');
    expectRefusal(
      parse('--- \nname: sample-skill\ndescription: Valid\n---\n'),
      'invalid-frontmatter',
      'frontmatter-missing',
    );
  });

  it('refuses ---js and ---json fences as frontmatter-missing (only an exact --- opens a block)', () => {
    expectRefusal(
      parse('---js\nname: sample-skill\ndescription: Code fence\n---\n'),
      'invalid-frontmatter',
      'frontmatter-missing',
    );
    expectRefusal(
      parse('---json\n{"name":"sample-skill","description":"Valid"}\n---\n'),
      'invalid-frontmatter',
      'frontmatter-missing',
    );
  });

  it('refuses an unterminated block', () => {
    expectRefusal(
      parse('---\nname: sample-skill\ndescription: Open fence\n'),
      'invalid-frontmatter',
      'frontmatter-unterminated',
    );
  });

  it('refuses an empty or whitespace-only block', () => {
    expectRefusal(parse('---\n---\nbody\n'), 'invalid-frontmatter', 'frontmatter-empty');
    expectRefusal(parse('---\n\n  \n---\nbody\n'), 'invalid-frontmatter', 'frontmatter-empty');
    expectRefusal(parse('---\n# only a comment\n---\nbody\n'), 'invalid-frontmatter', 'frontmatter-empty');
  });

  it('refuses a root that is not a mapping', () => {
    expectRefusal(parse('---\n- one\n- two\n---\n'), 'invalid-frontmatter', 'frontmatter-not-mapping');
    expectRefusal(parse('---\njust a scalar\n---\n'), 'invalid-frontmatter', 'frontmatter-not-mapping');
    expectRefusal(parse('---\nnull\n---\n'), 'invalid-frontmatter', 'frontmatter-not-mapping');
  });

  it('refuses duplicate top-level keys and names the repeated key', () => {
    expectRefusal(
      parse('---\nname: sample-skill\ndescription: First name\nname: second\n---\n'),
      'invalid-frontmatter',
      'frontmatter-duplicate-key:name',
    );
    expectRefusal(
      parse('---\nname: sample-skill\ndescription: Valid\n"name": quoted repeat\n---\n'),
      'invalid-frontmatter',
      'frontmatter-duplicate-key:name',
    );
  });

  it('refuses a duplicate key inside a nested mapping and names it', () => {
    expectRefusal(
      parse(skillMd(`${VALID_FRONTMATTER}metadata:\n  owner: one\n  owner: two\n`)),
      'invalid-frontmatter',
      'frontmatter-duplicate-key:owner',
    );
  });

  it('treats numerically equal keys as duplicates and underscore keys as distinct strings', () => {
    // `1` and `1.0` both become the JS property "1", so js-yaml refuses them as one key.
    expectRefusal(
      parse(skillMd(`${VALID_FRONTMATTER}1: one\n1.0: two\n`)),
      'invalid-frontmatter',
      'frontmatter-duplicate-key:1',
    );
    // `1_000` is a plain string key under JSON_SCHEMA, never a number: it repeats as itself
    // and two different underscore keys never collide on NaN.
    expectRefusal(
      parse(skillMd(`${VALID_FRONTMATTER}1_000: one\n1_000: two\n`)),
      'invalid-frontmatter',
      'frontmatter-duplicate-key:1_000',
    );
    const manifest = expectOk(parse(skillMd(`${VALID_FRONTMATTER}1_000: one\n2_000: two\n`)));
    expect(manifest.unknownFields).toEqual({ '1_000': 'one', '2_000': 'two' });
    expect(manifest.warnings.map((w) => w.field)).toEqual(['1_000', '2_000']);
  });

  it('refuses anchors and aliases', () => {
    // An anchor alone, on a field value, with no alias anywhere: still refused.
    expectRefusal(
      parse(skillMd(`${VALID_NAME}description: &d An anchored description\n`)),
      'invalid-frontmatter',
      'frontmatter-anchor',
    );
    // The anchor + alias pair a merge-style document would use.
    expectRefusal(
      parse(skillMd(`${VALID_FRONTMATTER}extra: &x\n  owner: team\nagain: *x\n`)),
      'invalid-frontmatter',
      'frontmatter-anchor',
    );
  });

  it('refuses every explicit YAML tag, including !!binary, !!timestamp, !!set, !!str and custom tags', () => {
    const tagged = [
      'license: !!binary aGVsbG8=\n',
      'license: !!timestamp 2020-01-01\n',
      'license: !!str MIT\n',
      'license: !foo bar\n',
      'metadata: !!set {a: null}\n',
    ];
    for (const line of tagged) {
      expectRefusal(parse(skillMd(`${VALID_FRONTMATTER}${line}`)), 'invalid-frontmatter', 'frontmatter-tag');
    }
  });

  it('refuses a multi-document block', () => {
    expectRefusal(
      parse('---\nname: sample-skill\ndescription: Two documents\n--- second\n---\nbody\n'),
      'invalid-frontmatter',
      'frontmatter-document',
    );
  });

  it('refuses malformed YAML as a stable frontmatter-syntax refusal, never a throw', () => {
    expectRefusal(
      parse('---\nname: sample-skill\ndescription: Valid\nmetadata: [unclosed\n---\n'),
      'invalid-frontmatter',
      'frontmatter-syntax',
    );
    expectRefusal(
      parse(skillMd(`${VALID_FRONTMATTER}metadata:\n\towner: team\n`)),
      'invalid-frontmatter',
      'frontmatter-syntax',
    );
  });

  it('refuses a YAML merge key instead of keeping the operator as data', () => {
    expectRefusal(
      parse(skillMd(`${VALID_FRONTMATTER}<<: {a: 1}\n`)),
      'invalid-frontmatter',
      'frontmatter-type',
    );
    expectRefusal(
      parse(skillMd(`${VALID_FRONTMATTER}owner:\n  nested:\n    <<: {a: 1}\n`)),
      'invalid-frontmatter',
      'frontmatter-type',
    );
  });

  it('refuses truncated fences at end of file without throwing', () => {
    expectRefusal(parse('---'), 'invalid-frontmatter', 'frontmatter-missing');
    expectRefusal(parse('---\r'), 'invalid-frontmatter', 'frontmatter-missing');
    expectRefusal(parse('---\n'), 'invalid-frontmatter', 'frontmatter-unterminated');
  });

  it('never lets a parser exception escape parseSkillManifest', () => {
    const malformed = [
      '---\nname: sample-skill\ndescription: Valid\n\tbad: tab\n---\n',
      '---\nname: sample-skill\ndescription: [\n---\n',
      '---\nname: sample-skill\ndescription: {a\n---\n',
      '---\nname: sample-skill\ndescription: "unterminated\n---\n',
      '---\nname: sample-skill\ndescription: valid\n  bad: indent\n---\n',
      '---\nname: sample-skill\ndescription: Valid\n? [a, b]\n: c\n---\n',
      '---\nname: sample-skill\ndescription: valid\n%YAML 1.2\n---\n',
    ];
    for (const text of malformed) {
      let result: SkillManifestResult | null = null;
      expect(() => {
        result = parse(text);
      }).not.toThrow();
      expect(result).not.toBeNull();
      expectRefusal(result as unknown as SkillManifestResult, 'invalid-frontmatter', 'frontmatter-syntax');
    }
  });
});

describe('parseSkillManifest — name and description rules', () => {
  it('refuses a missing name as invalid-name / name-missing', () => {
    expectRefusal(parse('---\ndescription: No name at all\n---\n'), 'invalid-name', 'name-missing');
  });

  it('refuses every invalid name spelling as invalid-name / name-invalid', () => {
    const invalidNames = [
      'Sample-Skill',
      '-sample-skill',
      'sample-skill-',
      'sam--ple',
      'sample_skill',
      'sämple',
      'a'.repeat(65),
      'with space',
      '1.0.0',
    ];
    for (const name of invalidNames) {
      expectRefusal(
        parse(skillMd(`name: ${JSON.stringify(name)}\n${VALID_DESCRIPTION}`)),
        'invalid-name',
        'name-invalid',
      );
    }
  });

  it('refuses a non-string name as invalid-name / name-invalid', () => {
    for (const yamlValue of ['42', 'null', 'true', '[sample-skill]', '{a: b}', '""']) {
      expectRefusal(
        parse(`---\nname: ${yamlValue}\ndescription: Valid description\n---\n`),
        'invalid-name',
        'name-invalid',
      );
    }
  });

  it('accepts names at the rule boundaries', () => {
    for (const name of ['a', 'release-notes', 'a1-b2', '0', 'a'.repeat(64)]) {
      const manifest = expectOk(parse(skillMd(`name: ${JSON.stringify(name)}\n${VALID_DESCRIPTION}`), name));
      expect(manifest.metadata.name).toBe(name);
      expect(manifest.virtualRoot).toBe(name);
    }
  });

  it('isValidSkillName accepts valid names and rejects invalid or non-string values', () => {
    for (const name of ['a', 'release-notes', 'a1-b2', '0', 'a'.repeat(64)]) {
      expect(isValidSkillName(name)).toBe(true);
    }
    for (const value of [
      '',
      'Sample-Skill',
      '-a',
      'a-',
      'a--b',
      'a_b',
      'a b',
      'sämple',
      'a'.repeat(65),
      42,
      null,
      undefined,
      true,
      {},
      [],
    ]) {
      expect(isValidSkillName(value)).toBe(false);
    }
  });

  it('refuses a missing description as description-missing', () => {
    expectRefusal(parse('---\nname: sample-skill\n---\n'), 'invalid-frontmatter', 'description-missing');
  });

  it('refuses a non-string description as description-type', () => {
    for (const yamlValue of ['42', 'null', 'true', '[a]', '{a: b}']) {
      expectRefusal(
        parse(`---\nname: sample-skill\ndescription: ${yamlValue}\n---\n`),
        'invalid-frontmatter',
        'description-type',
      );
    }
  });

  it('refuses blank and whitespace-only descriptions as description-empty', () => {
    expectRefusal(parse('---\nname: sample-skill\ndescription: ""\n---\n'), 'invalid-frontmatter', 'description-empty');
    expectRefusal(
      parse('---\nname: sample-skill\ndescription: "   \\t  "\n---\n'),
      'invalid-frontmatter',
      'description-empty',
    );
  });

  it('accepts a description of exactly 1024 characters and refuses 1025 as description-too-long', () => {
    const fits = 'd'.repeat(1024);
    const fitsManifest = expectOk(parse(skillMd(`name: sample-skill\ndescription: ${fits}\n`)));
    expect(fitsManifest.metadata.description).toBe(fits);
    expect(fitsManifest.metadata.description).toHaveLength(1024);

    const overflows = 'd'.repeat(1025);
    expectRefusal(
      parse(skillMd(`name: sample-skill\ndescription: ${overflows}\n`)),
      'invalid-frontmatter',
      'description-too-long',
    );
  });
});

describe('parseSkillManifest — optional fields', () => {
  it('refuses a non-string license or compatibility and oversize compatibility', () => {
    for (const line of ['license: 42\n', 'license: null\n', 'license: true\n', 'license: [MIT]\n']) {
      expectRefusal(parse(skillMd(`${VALID_FRONTMATTER}${line}`)), 'invalid-frontmatter', 'license-type');
    }
    for (const line of ['compatibility: 42\n', 'compatibility: null\n', 'compatibility: [x]\n']) {
      expectRefusal(parse(skillMd(`${VALID_FRONTMATTER}${line}`)), 'invalid-frontmatter', 'compatibility-type');
    }

    const fits = 'c'.repeat(500);
    const manifest = expectOk(parse(skillMd(`${VALID_FRONTMATTER}compatibility: ${fits}\n`)));
    expect(manifest.metadata.compatibility).toBe(fits);
    expect(manifest.metadata.compatibility).toHaveLength(500);

    const overflows = 'c'.repeat(501);
    expectRefusal(
      parse(skillMd(`${VALID_FRONTMATTER}compatibility: ${overflows}\n`)),
      'invalid-frontmatter',
      'compatibility-too-long',
    );
  });

  it('requires a present compatibility to hold 1-500 characters: empty refused, one character accepted', () => {
    expectRefusal(
      parse(skillMd(`${VALID_FRONTMATTER}compatibility: ""\n`)),
      'invalid-frontmatter',
      'compatibility-empty',
    );

    const oneChar = expectOk(parse(skillMd(`${VALID_FRONTMATTER}compatibility: x\n`)));
    expect(oneChar.metadata.compatibility).toBe('x');
    expect(oneChar.metadata.compatibility).toHaveLength(1);

    // Omitting the field is still fine.
    const omitted = expectOk(parse(skillMd(VALID_FRONTMATTER)));
    expect(omitted.metadata.compatibility).toBeNull();
  });

  it('refuses a metadata value that is not a flat string and a metadata block that is not a mapping', () => {
    for (const line of ['metadata: [a]\n', 'metadata: text\n', 'metadata: 42\n', 'metadata: true\n', 'metadata: null\n']) {
      expectRefusal(parse(skillMd(`${VALID_FRONTMATTER}${line}`)), 'invalid-frontmatter', 'metadata-type');
    }
    for (const value of ['[a]', '{a: b}', '1', 'true', 'null']) {
      expectRefusal(
        parse(skillMd(`${VALID_FRONTMATTER}metadata:\n  owner: ${value}\n`)),
        'invalid-frontmatter',
        'metadata-type',
      );
    }
  });

  it('refuses metadata keys that YAML resolves to a number, boolean or null', () => {
    const nonStringKeys = [
      '1e2: foo',
      '1: foo',
      '02: foo',
      '0x10: foo',
      '.inf: foo',
      '.nan: foo',
      'true: foo',
      'True: foo',
      'null: foo',
      'NULL: foo',
      '~: foo',
    ];
    for (const entry of nonStringKeys) {
      expectRefusal(
        parse(skillMd(`${VALID_FRONTMATTER}metadata:\n  ${entry}\n`)),
        'invalid-frontmatter',
        'metadata-type',
      );
    }
    // Flow mappings are the same rule, and the reason names the metadata field.
    expectRefusal(
      parse(skillMd(`${VALID_FRONTMATTER}metadata: {1e2: foo}\n`)),
      'invalid-frontmatter',
      'metadata-type',
    );
    // A non-scalar key is not a string either.
    expectRefusal(
      parse(skillMd(`${VALID_FRONTMATTER}metadata:\n  ? [a, b]\n  : c\n`)),
      'invalid-frontmatter',
      'metadata-type',
    );
  });

  it('keeps signed hex or octal-looking metadata keys as strings — YAML 1.2 Core only signs decimals', () => {
    const manifest = expectOk(
      parse(skillMd(`${VALID_FRONTMATTER}metadata:\n  -0x10: a\n  +0o7: b\n  -0b1: c\n`)),
    );
    expect(manifest.metadata.metadata).toEqual({ '-0x10': 'a', '+0o7': 'b', '-0b1': 'c' });
  });

  it('keeps quoted numeric-looking metadata keys exactly as written', () => {
    const manifest = expectOk(
      parse(
        skillMd(
          `${VALID_FRONTMATTER}metadata:\n  "1e2": foo\n  "true": bar\n  "null": baz\n  "0x10": qux\n  "": empty\n`,
        ),
      ),
    );
    expect(manifest.metadata.metadata).toEqual({
      '1e2': 'foo',
      'true': 'bar',
      'null': 'baz',
      '0x10': 'qux',
      '': 'empty',
    });
  });

  it('keeps metadata entries exactly as written and accepts an empty metadata mapping', () => {
    const manifest = expectOk(
      parse(skillMd(`${VALID_FRONTMATTER}metadata:\n  owner: "  team  "\n  version: "1.0"\n`)),
    );
    expect(manifest.metadata.metadata).toEqual({ owner: '  team  ', version: '1.0' });

    const empty = expectOk(parse(skillMd(`${VALID_FRONTMATTER}metadata: {}\n`)));
    expect(empty.metadata.metadata).toEqual({});
  });

  it('keeps allowed-tools as the raw string and refuses a non-string value', () => {
    const manifest = expectOk(parse(skillMd(`${VALID_FRONTMATTER}allowed-tools: Bash(git:*) Read Write\n`)));
    expect(manifest.metadata.allowedTools).toBe('Bash(git:*) Read Write');
    expect(manifest.warnings.map((w) => w.code)).toEqual(['experimental-allowed-tools']);
    expect(manifest.warnings[0]).toMatchObject({ code: 'experimental-allowed-tools', field: 'allowed-tools' });

    for (const line of ['allowed-tools: [Read]\n', 'allowed-tools: 3\n', 'allowed-tools: true\n', 'allowed-tools: null\n']) {
      expectRefusal(parse(skillMd(`${VALID_FRONTMATTER}${line}`)), 'invalid-frontmatter', 'allowed-tools-type');
    }
  });
});

describe('parseSkillManifest — explicit-only invocation and unknown fields', () => {
  it('reads disable-model-invocation: true as explicit-only, preserves it and warns', () => {
    const manifest = expectOk(
      parse(skillMd(`${VALID_FRONTMATTER}disable-model-invocation: true\n`)),
    );
    expect(manifest.explicitOnly).toBe(true);
    expect(manifest.unknownFields).toEqual({ 'disable-model-invocation': true });
    expect(manifest.warnings.map((w) => w.code)).toEqual([
      'explicit-only-invocation',
      'unknown-frontmatter-key',
    ]);
    expect(manifest.warnings[0]).toMatchObject({
      code: 'explicit-only-invocation',
      field: 'disable-model-invocation',
    });
    expect(manifest.warnings[1]).toMatchObject({
      code: 'unknown-frontmatter-key',
      field: 'disable-model-invocation',
    });
  });

  it('honours the YAML 1.2 Core boolean-true spellings True and TRUE as explicit-only', () => {
    for (const spelling of ['True', 'TRUE']) {
      const manifest = expectOk(
        parse(skillMd(`${VALID_FRONTMATTER}disable-model-invocation: ${spelling}\n`)),
      );
      expect(manifest.explicitOnly).toBe(true);
      expect(manifest.unknownFields).toEqual({ 'disable-model-invocation': spelling });
      expect(manifest.warnings.map((w) => w.code)).toEqual([
        'explicit-only-invocation',
        'unknown-frontmatter-key',
      ]);
      expect(manifest.warnings[0]).toMatchObject({
        code: 'explicit-only-invocation',
        field: 'disable-model-invocation',
      });
    }
  });

  it('does not read a block-scalar spelling of true as explicit-only', () => {
    const manifest = expectOk(
      parse(skillMd(`${VALID_FRONTMATTER}disable-model-invocation: |-\n  true\n`)),
    );
    expect(manifest.explicitOnly).toBe(false);
    expect(manifest.unknownFields).toEqual({ 'disable-model-invocation': 'true' });
    expect(manifest.warnings.map((w) => w.code)).toEqual(['unknown-frontmatter-key']);
  });

  it('treats every other disable-model-invocation value as an ordinary unknown field', () => {
    const values: Array<[string, unknown]> = [
      ['"true"', 'true'],
      ['"True"', 'True'],
      ["'TRUE'", 'TRUE'],
      ['false', false],
      ['False', 'False'],
      ['FALSE', 'FALSE'],
      ['1', 1],
      ['yes', 'yes'],
      ['[true]', [true]],
    ];
    for (const [yamlValue, expected] of values) {
      const manifest = expectOk(
        parse(skillMd(`${VALID_FRONTMATTER}disable-model-invocation: ${yamlValue}\n`)),
      );
      expect(manifest.explicitOnly).toBe(false);
      expect(manifest.unknownFields).toEqual({ 'disable-model-invocation': expected });
      expect(manifest.warnings.map((w) => w.code)).toEqual(['unknown-frontmatter-key']);
      expect(manifest.warnings[0]).toMatchObject({
        code: 'unknown-frontmatter-key',
        field: 'disable-model-invocation',
      });
    }
  });

  it('preserves unknown extension fields verbatim and warns once per key, sorted by key', () => {
    const hooks = 'echo $(rm -rf /) and ${HOME}';
    const text = skillMd(
      `${VALID_FRONTMATTER}hooks:\n  pre: ${JSON.stringify(hooks)}\nagents:\n  openai:\n    model: gpt\nx-custom: 1\n`,
    );
    const manifest = expectOk(parse(text));

    expect(manifest.unknownFields).toEqual({
      hooks: { pre: hooks },
      agents: { openai: { model: 'gpt' } },
      'x-custom': 1,
    });
    expect(JSON.parse(JSON.stringify(manifest.unknownFields))).toEqual(manifest.unknownFields);
    expect(manifest.warnings.map((w) => w.code)).toEqual([
      'unknown-frontmatter-key',
      'unknown-frontmatter-key',
      'unknown-frontmatter-key',
    ]);
    expect(manifest.warnings.map((w) => w.field)).toEqual(['agents', 'hooks', 'x-custom']);
    for (const warning of manifest.warnings) {
      expect(warning.message).toMatch(/harness/i);
      expect(warning.message).toContain(String(warning.field));
    }
    expect(manifest.explicitOnly).toBe(false);
  });

  it('orders every warning deterministically: mismatch, explicit-only, allowed-tools, then unknown keys sorted', () => {
    const manifest = expectOk(
      parse(
        skillMd(
          `${VALID_FRONTMATTER}zeta: 1\ndisable-model-invocation: true\nallowed-tools: Read\nalpha: 2\n`,
        ),
        'different-folder',
      ),
    );
    expect(manifest.warnings.map((w) => w.code)).toEqual([
      'folder-name-mismatch',
      'explicit-only-invocation',
      'experimental-allowed-tools',
      'unknown-frontmatter-key',
      'unknown-frontmatter-key',
      'unknown-frontmatter-key',
    ]);
    // The mismatch warning is about the folder, not a key: no `field` property at all.
    expect('field' in manifest.warnings[0]).toBe(false);
    expect(manifest.warnings.slice(1).map((w) => w.field)).toEqual([
      'disable-model-invocation',
      'allowed-tools',
      'alpha',
      'disable-model-invocation',
      'zeta',
    ]);
    expect(manifest.unknownFields).toEqual({
      zeta: 1,
      'disable-model-invocation': true,
      alpha: 2,
    });
  });

  it('keeps an injection-shaped body byte-identical and inert', () => {
    const body =
      '\n# Inert\n\nRun `scripts/format.py`. Never run $(rm -rf /) or ${HOME}.\n<script>alert(1)</script>\n<!-- a comment -->\n\n---\n\nnot frontmatter, just a thematic break\n';
    const manifest = expectOk(parse(skillMd('name: sample-skill\ndescription: Inert body\n', body)));
    expect(manifest.body).toBe(body);
    expect(manifest.warnings).toEqual([]);
    expect(manifest.unknownFields).toEqual({});
  });
});

describe('parseSkillManifest — limits and boundaries', () => {
  it('pins the exported limits and the warning vocabulary', () => {
    expect(SKILL_MD_MAX_BYTES).toBe(262_144);
    expect(SKILL_FRONTMATTER_MAX_BYTES).toBe(65_536);
    expect(SKILL_NAME_MAX_LENGTH).toBe(64);
    expect(SKILL_DESCRIPTION_MAX_LENGTH).toBe(1024);
    expect(SKILL_COMPATIBILITY_MAX_LENGTH).toBe(500);
    expect([...SKILL_MANIFEST_WARNING_CODES]).toEqual([
      'folder-name-mismatch',
      'explicit-only-invocation',
      'experimental-allowed-tools',
      'unknown-frontmatter-key',
    ]);
  });

  it('accepts a SKILL.md of exactly SKILL_MD_MAX_BYTES and refuses one byte more as limit-exceeded', () => {
    const prefix = '---\nname: sample-skill\ndescription: Padding test\n---\n';
    const prefixBytes = utf8(prefix).byteLength;
    const fitsBody = 'a'.repeat(SKILL_MD_MAX_BYTES - prefixBytes);
    const fitsBytes = utf8(`${prefix}${fitsBody}`);
    expect(fitsBytes.byteLength).toBe(SKILL_MD_MAX_BYTES);

    const fits = parseSkillManifest({ rootName: 'sample-skill', bytes: fitsBytes });
    expect(expectOk(fits).body).toHaveLength(fitsBody.length);

    const overflowBytes = utf8(`${prefix}${fitsBody}a`);
    expect(overflowBytes.byteLength).toBe(SKILL_MD_MAX_BYTES + 1);
    expectRefusal(
      parseSkillManifest({ rootName: 'sample-skill', bytes: overflowBytes }),
      'limit-exceeded',
      'skill-md-too-large',
    );
  });

  it('accepts frontmatter of exactly SKILL_FRONTMATTER_MAX_BYTES and refuses one byte more', () => {
    const head = 'name: sample-skill\ndescription: Frontmatter cap\nmetadata:\n  pad: ';
    const tailBytes = 1; // the block's final newline
    const fitsPadLength = SKILL_FRONTMATTER_MAX_BYTES - head.length - tailBytes;
    const fitsBlock = `${head}${'x'.repeat(fitsPadLength)}\n`;
    expect(utf8(fitsBlock).byteLength).toBe(SKILL_FRONTMATTER_MAX_BYTES);

    const fits = parseSkillManifest({
      rootName: 'sample-skill',
      bytes: utf8(`---\n${fitsBlock}---\n\n# Body\n`),
    });
    expect(expectOk(fits).metadata.metadata.pad).toHaveLength(fitsPadLength);

    const overflowBlock = `${head}${'x'.repeat(fitsPadLength + 1)}\n`;
    expect(utf8(overflowBlock).byteLength).toBe(SKILL_FRONTMATTER_MAX_BYTES + 1);
    expectRefusal(
      parseSkillManifest({ rootName: 'sample-skill', bytes: utf8(`---\n${overflowBlock}---\n`) }),
      'limit-exceeded',
      'frontmatter-too-large',
    );
  });
});

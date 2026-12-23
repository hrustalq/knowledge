import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isSkillTaskRole,
  SKILL_FILE_KINDS,
  SKILL_PACKAGE_ERROR_CODES,
  SKILL_REVIEW_STATUSES,
  SKILL_SOURCE_KINDS,
  SKILL_TARGET_KINDS,
  SKILL_TASK_ROLES,
  validateSkillTarget,
  validateSkillTargetInput,
  type SkillFileDescriptor,
  type SkillFileKind,
  type SkillProvenance,
  type SkillReviewStatus,
  type SkillRoleAssignment,
  type SkillRoleRequest,
  type SkillSourceKind,
  type SkillTarget,
  type SkillTargetInput,
} from '@knowledge/contracts/ai/skills';

/**
 * The portable skill-package contract (#1901, milestone 17 "Install and reuse
 * Agent Skills across Knowledge agents"): the target and target-input
 * validators, the pinned vocabularies, the task-role shapes, and the shared
 * release-notes fixture (v1 and v2 differ only in `scripts/format.py`). The
 * import above goes through the `@knowledge/contracts/ai/skills` subpath on
 * purpose — if the buildless export wiring were wrong, this file would not
 * load as runtime values.
 */

const WS = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';

const FIXTURE_ROOT = join(import.meta.dirname, 'fixtures', 'skills', 'release-notes');
const PACKAGE_NAME = 'release-notes';

/** The four resolved scopes; each case below mutates one field of one of these. */
const VALID_TARGETS: SkillTarget[] = [
  { kind: 'built-in' },
  { kind: 'workspace', workspaceId: WS },
  { kind: 'project', workspaceId: WS, projectId: PROJECT },
  { kind: 'personal', workspaceId: WS, ownerId: OWNER },
];

/** The three scopes a client may choose; no server-derived id appears here. */
const VALID_INPUTS: SkillTargetInput[] = [
  { kind: 'workspace' },
  { kind: 'project', projectId: PROJECT },
  { kind: 'personal' },
];

/** Asserts one refusal and that the same kind's valid shape still passes, so the refusal is attributable. */
function expectTargetRefusal(value: unknown, reason: string): void {
  expect(validateSkillTarget(value)).toEqual({ ok: false, reason });
}

function expectInputRefusal(value: unknown, reason: string): void {
  expect(validateSkillTargetInput(value)).toEqual({ ok: false, reason });
}

describe('validateSkillTarget', () => {
  it('accepts each resolved scope shape and round-trips it through JSON', () => {
    for (const target of VALID_TARGETS) {
      expect(validateSkillTarget(target)).toEqual({ ok: true, target });
      const roundTripped = JSON.parse(JSON.stringify(target)) as SkillTarget;
      expect(roundTripped).toEqual(target);
      const result = validateSkillTarget(roundTripped);
      expect(result).toEqual({ ok: true, target });
      if (result.ok) expect(result.target).not.toBe(roundTripped);
    }
  });

  it('refuses impossible target shapes with a stable reason', () => {
    // Each kind's valid shape passes before its mutation is refused.
    expect(validateSkillTarget(VALID_TARGETS[0]).ok).toBe(true);
    expect(validateSkillTarget(VALID_TARGETS[1]).ok).toBe(true);
    expect(validateSkillTarget(VALID_TARGETS[2]).ok).toBe(true);
    expect(validateSkillTarget(VALID_TARGETS[3]).ok).toBe(true);

    // A built-in carries no scope id; any scope field is an unknown key.
    expectTargetRefusal({ kind: 'built-in', workspaceId: WS }, 'target-unknown-key:workspaceId');
    expectTargetRefusal({ kind: 'built-in', projectId: PROJECT }, 'target-unknown-key:projectId');
    expectTargetRefusal({ kind: 'built-in', ownerId: OWNER }, 'target-unknown-key:ownerId');

    // Exact field sets: a kind refuses another kind's fields.
    expectTargetRefusal({ kind: 'workspace', workspaceId: WS, projectId: PROJECT }, 'target-unknown-key:projectId');
    expectTargetRefusal({ kind: 'workspace', workspaceId: WS, ownerId: OWNER }, 'target-unknown-key:ownerId');
    expectTargetRefusal({ kind: 'project', workspaceId: WS, projectId: PROJECT, ownerId: OWNER }, 'target-unknown-key:ownerId');
    expectTargetRefusal({ kind: 'personal', workspaceId: WS, ownerId: OWNER, extra: true }, 'target-unknown-key:extra');

    // Missing scope ids.
    expectTargetRefusal({ kind: 'project', workspaceId: WS }, 'target-scope');
    expectTargetRefusal({ kind: 'project', projectId: PROJECT }, 'target-scope');
    expectTargetRefusal({ kind: 'personal', workspaceId: WS }, 'target-owner');
    expectTargetRefusal({ kind: 'personal', ownerId: OWNER }, 'target-scope');

    // Unknown kinds, including a missing one.
    for (const kind of ['builtin', 'team', 'Workspace', '', 42, undefined]) {
      expectTargetRefusal({ kind, workspaceId: WS }, 'target-kind');
    }

    // Empty, whitespace-only and non-string ids.
    for (const workspaceId of ['', '   ', 42, null, undefined]) {
      expectTargetRefusal({ kind: 'workspace', workspaceId }, 'target-scope');
      expectTargetRefusal({ kind: 'project', workspaceId, projectId: PROJECT }, 'target-scope');
      expectTargetRefusal({ kind: 'personal', workspaceId, ownerId: OWNER }, 'target-scope');
    }
    for (const projectId of ['', '   ', 42, null, undefined]) {
      expectTargetRefusal({ kind: 'project', workspaceId: WS, projectId }, 'target-scope');
    }
    for (const ownerId of ['', '   ', 42, null, undefined]) {
      expectTargetRefusal({ kind: 'personal', workspaceId: WS, ownerId }, 'target-owner');
    }

    // Not a plain JSON object.
    for (const value of [null, undefined, [], 'workspace', 42, new Date()]) {
      expectTargetRefusal(value, 'target-not-object');
    }
  });

  it('is pure: it never mutates the caller value', () => {
    const value = { kind: 'personal', workspaceId: WS, ownerId: OWNER };
    const before = JSON.stringify(value);
    expect(validateSkillTarget(value)).toEqual({ ok: true, target: value });
    expect(JSON.stringify(value)).toBe(before);
  });
});

describe('validateSkillTargetInput', () => {
  it('accepts each client-chosen scope and round-trips it through JSON', () => {
    for (const input of VALID_INPUTS) {
      expect(validateSkillTargetInput(input)).toEqual({ ok: true, target: input });
      const roundTripped = JSON.parse(JSON.stringify(input)) as SkillTargetInput;
      expect(roundTripped).toEqual(input);
      const result = validateSkillTargetInput(roundTripped);
      expect(result).toEqual({ ok: true, target: input });
      if (result.ok) expect(result.target).not.toBe(roundTripped);
    }
  });

  it('refuses server-derived identity on a client request as unknown keys', () => {
    // Each valid input kind passes before the server-derived key is added.
    expect(validateSkillTargetInput(VALID_INPUTS[0]).ok).toBe(true);
    expect(validateSkillTargetInput(VALID_INPUTS[1]).ok).toBe(true);
    expect(validateSkillTargetInput(VALID_INPUTS[2]).ok).toBe(true);

    expectInputRefusal({ kind: 'workspace', workspaceId: WS }, 'target-unknown-key:workspaceId');
    expectInputRefusal({ kind: 'personal', ownerId: OWNER }, 'target-unknown-key:ownerId');
    expectInputRefusal({ kind: 'personal', workspaceId: WS, ownerId: OWNER }, 'target-unknown-key:workspaceId');
    expectInputRefusal({ kind: 'workspace', installationId: 'i-1' }, 'target-unknown-key:installationId');
    expectInputRefusal({ kind: 'workspace', objectKey: 'skills/release-notes' }, 'target-unknown-key:objectKey');
    expectInputRefusal({ kind: 'project', projectId: PROJECT, versionId: 'v-1' }, 'target-unknown-key:versionId');
    expectInputRefusal({ kind: 'project', projectId: PROJECT, digest: 'a'.repeat(64) }, 'target-unknown-key:digest');
    expectInputRefusal({ kind: 'project', projectId: PROJECT, ownerId: OWNER }, 'target-unknown-key:ownerId');
  });

  it('refuses a built-in, an unknown kind, a missing project id and non-objects', () => {
    // Each valid input kind passes before its mutation is refused.
    expect(validateSkillTargetInput(VALID_INPUTS[0]).ok).toBe(true);
    expect(validateSkillTargetInput(VALID_INPUTS[1]).ok).toBe(true);
    expect(validateSkillTargetInput(VALID_INPUTS[2]).ok).toBe(true);
    expectInputRefusal({ kind: 'built-in' }, 'target-kind');
    for (const kind of ['builtin', 'team', 'Workspace', '', 42, undefined]) {
      expectInputRefusal({ kind, projectId: PROJECT }, 'target-kind');
    }
    expectInputRefusal({ kind: 'project' }, 'target-scope');
    for (const projectId of ['', '   ', 42, null, undefined]) {
      expectInputRefusal({ kind: 'project', projectId }, 'target-scope');
    }
    for (const value of [null, undefined, [], 'workspace', 42, new Date()]) {
      expectInputRefusal(value, 'target-not-object');
    }
  });
});

/** The path rules a package file's descriptor kind follows (D4); #1903 owns the real classifier. */
function kindOfPath(path: string): SkillFileKind {
  if (path === 'SKILL.md') return 'skill-md';
  if (path === 'LICENSE') return 'license';
  if (path.startsWith('references/')) return 'reference';
  if (path.startsWith('templates/')) return 'template';
  if (path.startsWith('assets/')) return 'asset';
  if (path.startsWith('scripts/')) return 'script';
  if (path === 'agents/openai.yaml') return 'agent-config';
  return 'other';
}

/** The media types the fixture documents, checked beside the extension. */
function mediaTypeOf(path: string): string {
  if (path === 'LICENSE') return 'text/plain';
  switch (path.slice(path.lastIndexOf('.'))) {
    case '.md':
      return 'text/markdown';
    case '.png':
      return 'image/png';
    case '.py':
      return 'text/x-python';
    case '.yaml':
      return 'application/yaml';
    default:
      return 'application/octet-stream';
  }
}

interface ExpectedFixture {
  name: string;
  versions: Record<'v1' | 'v2', { files: SkillFileDescriptor[] }>;
}

/** Every file under a package root as sorted POSIX paths relative to that root; directories are walked, not listed. */
function listPackageFiles(packageRoot: string, prefix = ''): string[] {
  const paths: string[] = [];
  for (const entry of readdirSync(join(packageRoot, prefix), { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) paths.push(...listPackageFiles(packageRoot, relative));
    else paths.push(relative);
  }
  return paths.sort();
}

/**
 * How a package tree differs from its manifest: every file on disk the
 * manifest omits (`unexpected:<path>`) and every manifest path missing on disk
 * (`missing:<path>`), sorted. An empty list means the complete tree matches.
 */
function treeMismatch(packageRoot: string, manifestPaths: readonly string[]): string[] {
  const onDisk = listPackageFiles(packageRoot);
  const listed = new Set(manifestPaths);
  const present = new Set(onDisk);
  return [
    ...onDisk.filter((path) => !listed.has(path)).map((path) => `unexpected:${path}`),
    ...manifestPaths.filter((path) => !present.has(path)).map((path) => `missing:${path}`),
  ].sort();
}

describe('release-notes fixture', () => {
  it('matches expected.json for every version and file', () => {
    const expected = JSON.parse(readFileSync(join(FIXTURE_ROOT, 'expected.json'), 'utf8')) as ExpectedFixture;
    expect(expected.name).toBe(PACKAGE_NAME);

    for (const version of ['v1', 'v2'] as const) {
      const packageRoot = join(FIXTURE_ROOT, version, PACKAGE_NAME);
      const files = expected.versions[version].files;
      expect(files).toHaveLength(7);

      // The complete tree, not only the listed files: an extra file is a mismatch before any descriptor check.
      expect(listPackageFiles(packageRoot)).toEqual(files.map((file) => file.path).sort());

      const seen = new Set<string>();
      for (const file of files) {
        expect(Object.keys(file).sort()).toEqual(['executable', 'kind', 'mediaType', 'path', 'sha256', 'size']);
        expect(seen.has(file.path)).toBe(false);
        seen.add(file.path);

        const absolute = join(packageRoot, file.path);
        const bytes = readFileSync(absolute);
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
        expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(file.size).toBe(bytes.length);
        expect(file.kind).toBe(kindOfPath(file.path));
        expect(file.mediaType).toBe(mediaTypeOf(file.path));
        expect(file.executable).toBe((statSync(absolute).mode & 0o111) !== 0);
      }

      // The package root folder is named for the declared skill, in valid frontmatter.
      const skillMd = readFileSync(join(packageRoot, 'SKILL.md'), 'utf8');
      expect(skillMd.startsWith('---\n')).toBe(true);
      const closing = skillMd.indexOf('\n---\n', 4);
      expect(closing).toBeGreaterThan(4);
      const frontmatter = skillMd.slice(4, closing);
      expect(frontmatter).toContain(`name: ${expected.name}`);
      for (const key of ['description', 'license', 'compatibility', 'metadata', 'allowed-tools']) {
        expect(frontmatter).toMatch(new RegExp(`^${key}:`, 'm'));
      }
    }
  });

  it('keeps every path identical between v1 and v2 except scripts/format.py', () => {
    const expected = JSON.parse(readFileSync(join(FIXTURE_ROOT, 'expected.json'), 'utf8')) as ExpectedFixture;
    const v1Root = join(FIXTURE_ROOT, 'v1', PACKAGE_NAME);
    const v2Root = join(FIXTURE_ROOT, 'v2', PACKAGE_NAME);
    const v1Paths = expected.versions.v1.files.map((file) => file.path);
    const v2Paths = expected.versions.v2.files.map((file) => file.path);
    expect(v2Paths).toEqual(v1Paths);

    // Compare the whole trees too, so a file absent from expected.json cannot hide a difference.
    expect(listPackageFiles(v2Root)).toEqual(listPackageFiles(v1Root));
    expect(listPackageFiles(v1Root)).toEqual([...v1Paths].sort());

    const differing: string[] = [];
    for (const path of listPackageFiles(v1Root)) {
      const first = readFileSync(join(v1Root, path));
      const second = readFileSync(join(v2Root, path));
      if (!first.equals(second)) differing.push(path);
    }
    expect(differing).toEqual(['scripts/format.py']);

    // The one changed file is a real change, not just a touched mtime.
    const v1Script = expected.versions.v1.files.find((file) => file.path === 'scripts/format.py');
    const v2Script = expected.versions.v2.files.find((file) => file.path === 'scripts/format.py');
    expect(v1Script?.sha256).not.toBe(v2Script?.sha256);
  });

  it('catches a file on disk that expected.json does not list, and a listed file that is missing', () => {
    const expected = JSON.parse(readFileSync(join(FIXTURE_ROOT, 'expected.json'), 'utf8')) as ExpectedFixture;
    const manifestPaths = expected.versions.v1.files.map((file) => file.path).sort();
    const scratch = mkdtempSync(join(tmpdir(), 'release-notes-fixture-'));
    try {
      const copy = join(scratch, PACKAGE_NAME);
      cpSync(join(FIXTURE_ROOT, 'v1', PACKAGE_NAME), copy, { recursive: true });
      expect(listPackageFiles(copy)).toEqual(manifestPaths);

      writeFileSync(join(copy, 'extra.md'), '# Extra\n');
      expect(treeMismatch(copy, manifestPaths)).toEqual(['unexpected:extra.md']);
      expect(listPackageFiles(copy)).not.toEqual(manifestPaths);

      rmSync(join(copy, 'extra.md'));
      rmSync(join(copy, 'SKILL.md'));
      expect(treeMismatch(copy, manifestPaths)).toEqual(['missing:SKILL.md']);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('skill task roles', () => {
  it('assigns one documentation skill and one shared frontend/UI skill', () => {
    const documentation: SkillRoleAssignment = { taskRoles: ['documentation'] };
    const handoff: SkillRoleAssignment = { taskRoles: ['handoff-frontend', 'handoff-ui'] };
    expect(documentation.taskRoles).toEqual(['documentation']);
    expect(handoff.taskRoles).toEqual(['handoff-frontend', 'handoff-ui']);
    expect(JSON.parse(JSON.stringify(handoff))).toEqual(handoff);
    for (const role of [...documentation.taskRoles, ...handoff.taskRoles]) {
      expect(isSkillTaskRole(role)).toBe(true);
    }
  });

  it('treats an absent taskRole as no role selected and round-trips a request with one', () => {
    const none: SkillRoleRequest = {};
    expect('taskRole' in none).toBe(false);
    expect(none.taskRole).toBeUndefined();
    expect(JSON.parse(JSON.stringify(none))).toEqual({});
    const selected: SkillRoleRequest = { taskRole: 'handoff-ui' };
    expect(JSON.parse(JSON.stringify(selected))).toEqual(selected);
    expect(isSkillTaskRole(selected.taskRole)).toBe(true);
  });

  it('accepts all four roles and rejects anything else', () => {
    for (const role of SKILL_TASK_ROLES) expect(isSkillTaskRole(role)).toBe(true);
    for (const value of ['handoff', 'documentation ', 'Documentation', 'backend-handoff', 'ui', '', 42, null, undefined]) {
      expect(isSkillTaskRole(value)).toBe(false);
    }
    expect([...SKILL_TASK_ROLES]).toEqual(['documentation', 'handoff-backend', 'handoff-frontend', 'handoff-ui']);
  });
});

describe('skill package vocabularies', () => {
  it('pins the target, source, file, review and error values', () => {
    expect([...SKILL_TARGET_KINDS]).toEqual(['built-in', 'workspace', 'project', 'personal']);
    expect([...SKILL_SOURCE_KINDS]).toEqual(['github', 'skills-sh', 'skills-hub', 'manual', 'bundled']);
    expect([...SKILL_FILE_KINDS]).toEqual([
      'skill-md',
      'license',
      'reference',
      'template',
      'asset',
      'script',
      'agent-config',
      'other',
    ]);
    expect([...SKILL_REVIEW_STATUSES]).toEqual(['pending', 'reviewing', 'passed', 'blocked', 'inconclusive']);
    expect([...SKILL_PACKAGE_ERROR_CODES]).toEqual([
      'invalid-target',
      'invalid-source',
      'invalid-manifest',
      'invalid-name',
      'invalid-frontmatter',
      'invalid-encoding',
      'invalid-path',
      'duplicate-path',
      'path-conflict',
      'missing-skill-md',
      'duplicate-skill-md',
      'limit-exceeded',
      'unsupported-entry',
      'unsupported-file-type',
      'digest-mismatch',
      'review-not-passed',
      'role-required',
      'invalid-role',
    ]);
  });

  it('constructs a provenance record with the nullable fields and round-trips it', () => {
    const provenance: SkillProvenance = {
      source: 'github',
      locator: 'acme/skills/release-notes@main',
      revision: '0123456789abcdef0123456789abcdef01234567',
      root: 'skills/release-notes',
      fetchedAt: '2026-12-20T10:00:00.000Z',
    };
    const source: SkillSourceKind = provenance.source;
    expect(source).toBe('github');
    expect(JSON.parse(JSON.stringify(provenance))).toEqual(provenance);
    for (const nullable of ['locator', 'revision', 'root', 'fetchedAt'] as const) {
      expect(provenance[nullable]).not.toBeNull();
    }
    const bundled: SkillProvenance = {
      source: 'bundled',
      locator: null,
      revision: null,
      root: null,
      fetchedAt: null,
    };
    expect(bundled.source).toBe('bundled');
    for (const value of SKILL_REVIEW_STATUSES) {
      const status: SkillReviewStatus = value;
      expect(JSON.parse(JSON.stringify(status))).toBe(status);
    }
  });
});

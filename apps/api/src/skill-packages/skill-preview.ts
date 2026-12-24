import type {
  SkillImportChoice,
  SkillImportPreview,
  SkillProvenance,
  SkillTaskRole,
} from '@knowledge/contracts/ai/skills';
import { findSecret } from '../common/secret-scan.js';
import {
  discoverGitHubSkill,
  fetchGitHubSkill,
  parseSkillGitHubLocator,
  type GitHubSkillContext,
  type GitHubSkillDiscovery,
  type GitHubSkillSourceResult,
} from './skill-github.js';
import type { PreviewSkillImportDto } from './skill-imports.dto.js';
import type { ParsedSkillManifest } from './skill-manifest.js';
import {
  parseSkillsHubLocator,
  resolveSkillsHubChoice,
  resolveSkillsHubSkill,
  type SkillsHubChoices,
} from './skill-skills-hub.js';
import { parseSkillsShLocator, resolveSkillsShSkill } from './skill-skills-sh.js';
import { validateSkillTree, type SkillTreeEntry, type SkillTreeManifest } from './skill-tree.js';

type Remote = {
  source: PreviewSkillImportDto['source'];
  locator: string;
  ref?: string;
  path?: string;
};

export interface Selection {
  choices: SkillImportChoice[];
  hub?: SkillsHubChoices;
  root?: string;
}

/** Server-only column. Never spread this object into a response or a queue message. */
export interface PreviewData {
  taskRoles: SkillTaskRole[];
  remote?: Remote;
  keyId?: string;
  sessionId?: string;
  selection?: Selection;
  summary?: SkillImportPreview;
  versions?: string[];
  updateInstallationId?: string | null;
}

export function manifestLabel(value: string | null) {
  return value && safeLabel(value) ? value : null;
}

function safeLabel(value: string): boolean {
  return value.length <= 2048 && !/[\p{Cc}\p{Cf}]/u.test(value) && !findSecret([value]);
}

/** Validate before persisting anything. Discard URL query/fragment and unused DTO fields. */
export function remoteSource(dto: PreviewSkillImportDto): Remote | null {
  const { source, skill, ref, path } = dto;
  const locator = dto.locator.split(/[?#]/, 1)[0];
  if (!safeLabel(locator) || (ref != null && !safeLabel(ref)) || (path != null && !safeLabel(path))) return null;
  if (source === 'github') {
    if (skill !== undefined || !parseSkillGitHubLocator({ repository: locator, ref, path }).ok) return null;
    return { source, locator, ref, path };
  }
  if (ref !== undefined || path !== undefined) return null;
  if (source === 'skills-sh') {
    const parsed = parseSkillsShLocator(skill === undefined ? { listingUrl: locator } : { repository: locator, skill });
    if (!parsed.ok) return null;
    const value = parsed.value;
    const url = `https://skills.sh/${value.owner}/${value.repo}/${value.skill}`;
    if (!safeLabel(url)) return null;
    return { source, locator: url };
  }
  if (source !== 'skills-hub' || skill !== undefined) return null;
  const parsed = parseSkillsHubLocator(locator.includes('/') ? { listingUrl: locator } : { slug: locator });
  if (!parsed.ok) return null;
  return { source, locator: parsed.value.listingUrl };
}

export function summarize(
  skill: ParsedSkillManifest,
  manifest: SkillTreeManifest,
  provenance: SkillProvenance,
  repository: string | null = null,
  advertisedVersion: string | null = null,
): SkillImportPreview {
  const { files, digest } = manifest;
  const warnings: string[] = [...new Set(skill.warnings.map((w) => w.code))];
  if (provenance.source === 'skills-hub' && !repository) warnings.push('completeness-warning');
  return {
    name: skill.virtualRoot,
    provenance,
    repository,
    advertisedVersion: manifestLabel(advertisedVersion),
    digest,
    sizeBytes: files.reduce((total, file) => total + file.size, 0),
    license: manifestLabel(skill.metadata.license),
    compatibility: manifestLabel(skill.metadata.compatibility),
    warnings,
    files,
    scripts: files.filter((file) => file.kind === 'script' || file.executable).map((file) => file.path),
  };
}

type Resolution = GitHubSkillSourceResult<Selection | { summary: SkillImportPreview; entries: SkillTreeEntry[] }>;
const invalid = { ok: false, code: 'invalid-source', reason: 'invalid-source' } as const;

function choices(
  result: Pick<GitHubSkillDiscovery, 'repository' | 'sha' | 'candidates'>,
  hub?: SkillsHubChoices,
): Resolution {
  const repository = `${result.repository.owner}/${result.repository.repo}`;
  if (!safeLabel(repository)) return invalid;
  const offered = result.candidates.flatMap(({ path, name }) =>
    name && safeLabel(path) && safeLabel(name) ? [{ root: path, name, revision: result.sha, repository }] : [],
  );
  if (!offered.length) return invalid;
  return { ok: true, value: { choices: offered, hub } };
}

/** The worker only ever fetches a selection by the SHA and repository we offered. */
export async function resolvePreview(
  remote: Remote,
  selection?: Selection,
  context?: GitHubSkillContext,
): Promise<Resolution> {
  const { source, locator } = remote;
  const fetchedAt = new Date().toISOString();
  if (selection) {
    const match = selection.choices.find((choice) => choice.root === selection.root);
    if (!match) return invalid;
    const result = selection.hub
      ? await resolveSkillsHubChoice(selection.hub, match.root, context)
      : await fetchGitHubSkill({ repository: match.repository, sha: match.revision, path: match.root }, context);
    if (!result.ok) return result;
    const pkg = result.value;
    if (pkg.sha !== match.revision || pkg.path !== match.root || !safeLabel(pkg.skill.virtualRoot)) return invalid;
    // GitHub offers folder labels. Only registry choices promise a declared name.
    if (source !== 'github' && pkg.skill.virtualRoot !== match.name) return invalid;
    const provenance = { source, locator, revision: pkg.sha, root: pkg.path, fetchedAt };
    const summary = summarize(pkg.skill, pkg.manifest, provenance, match.repository, selection.hub?.advertisedVersion);
    return { ok: true, value: { summary, entries: pkg.entries } };
  }
  if (source === 'github') {
    const result = await discoverGitHubSkill(
      { repository: locator, ref: remote.ref, path: remote.path, foldersOnly: true },
      context,
    );
    return result.ok ? choices(result.value) : result;
  }
  const result =
    source === 'skills-sh'
      ? await resolveSkillsShSkill({ listingUrl: locator }, context)
      : await resolveSkillsHubSkill({ listingUrl: locator }, context);
  if (!result.ok) return result;
  const value = result.value;
  if (value.status === 'choices') return choices(value, 'companionPaths' in value ? value : undefined);
  if (value.status === 'standalone-preview') {
    const entries = [{ path: 'SKILL.md', bytes: value.bytes }];
    const tree = validateSkillTree(entries);
    if (!tree.ok) return tree;
    const provenance = { source, locator, revision: null, root: null, fetchedAt };
    const summary = summarize(value.skill, tree.manifest, provenance, null, value.advertisedVersion);
    return { ok: true, value: { summary, entries } };
  }
  const pkg = 'value' in value ? value.value : value;
  const repository = `${pkg.repository.owner}/${pkg.repository.repo}`;
  if (!safeLabel(repository) || !safeLabel(pkg.path) || ('skillSlug' in pkg && pkg.skillSlug !== pkg.skill.virtualRoot))
    return invalid;
  const provenance = { source, locator, revision: pkg.sha, root: pkg.path, fetchedAt };
  const summary = summarize(
    pkg.skill,
    pkg.manifest,
    provenance,
    repository,
    'advertisedVersion' in pkg ? pkg.advertisedVersion : null,
  );
  return { ok: true, value: { summary, entries: pkg.entries } };
}

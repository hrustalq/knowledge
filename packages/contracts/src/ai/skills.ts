// ---------------------------------------------------------------------------
// Portable Agent Skills packages (#1901, milestone 17 "Install and reuse
// Agent Skills across Knowledge agents").
//
// A package is one folder in the Agent Skills format — a SKILL.md with YAML
// frontmatter plus optional references/, templates/, assets/, scripts/ and
// agents/ entries. An installation is its stable UUID at a scope; a version is
// an immutable manifest plus a content digest. This module is the vocabulary
// the rest of the milestone shares: the installation target and the client's
// target input, provenance, the file descriptor, review status, task roles and
// the closed list of error codes. Nothing here stores bytes, validates a
// package manifest or computes the tree digest: #1903 owns validation and the
// digest, #1939 owns role matching, and provider locator parsing belongs to
// #1909–#1911.
//
// Nothing here may import Node built-ins or a runtime dependency: the package
// is buildless and the web bundle imports it too (the rule
// `connectors/pipeline.ts` states), so the two validators are hand-written
// with stable reason strings, mirroring `validateConnectorPluginManifest` —
// no zod. Everything is pure, allocation-only and safe at runtime in the
// browser bundle.
// ---------------------------------------------------------------------------

/**
 * The four scopes an installation can live at. `built-in` ships with Knowledge
 * and is read-only across workspaces; the other three carry the scope ids the
 * server resolves in {@link SkillTarget}.
 */
export const SKILL_TARGET_KINDS = ['built-in', 'workspace', 'project', 'personal'] as const;
export type SkillTargetKind = (typeof SKILL_TARGET_KINDS)[number];

/**
 * Server-resolved scope of an installation. Exact field sets per kind:
 * `built-in` carries no scope id at all (a built-in with `workspaceId` is
 * refused), `workspace` needs a non-empty `workspaceId`, `project` needs
 * `workspaceId` and `projectId`, and `personal` needs `workspaceId` and
 * `ownerId`.
 */
export type SkillTarget =
  | { kind: 'built-in' }
  | { kind: 'workspace'; workspaceId: string }
  | { kind: 'project'; workspaceId: string; projectId: string }
  | { kind: 'personal'; workspaceId: string; ownerId: string };

/**
 * What a client may send to choose a scope: no `ownerId`, installation id or
 * object key. The owner of a `personal` install is the request's principal and
 * every other id is server-derived, so accepting one from a request would let
 * a caller choose someone else's scope ({@link validateSkillTargetInput}).
 */
export type SkillTargetInput =
  | { kind: 'workspace' }
  | { kind: 'project'; projectId: string }
  | { kind: 'personal' };

/** An accepted installation scope, or the stable machine reason it was refused. */
export type SkillTargetValidation =
  | { ok: true; target: SkillTarget }
  | { ok: false; reason: string };

/** An accepted client target input, or the stable machine reason it was refused. */
export type SkillTargetInputValidation =
  | { ok: true; target: SkillTargetInput }
  | { ok: false; reason: string };

/** The keys each resolved target kind may carry — the whole contract, per kind. */
const TARGET_KEYS: Record<SkillTargetKind, readonly string[]> = {
  'built-in': ['kind'],
  workspace: ['kind', 'workspaceId'],
  project: ['kind', 'workspaceId', 'projectId'],
  personal: ['kind', 'workspaceId', 'ownerId'],
};

/** The keys each client target input kind may carry: no server-derived id. */
const TARGET_INPUT_KEYS: Record<Exclude<SkillTargetKind, 'built-in'>, readonly string[]> = {
  workspace: ['kind'],
  project: ['kind', 'projectId'],
  personal: ['kind'],
};

/**
 * A plain JSON object and nothing else — the rule `connectors/plugins.ts`
 * holds: an array, a class instance, a `Date` or a prototype-carrying object
 * is refused, because `Object.keys` sees only own keys and an inherited key
 * would otherwise walk past the unknown-key refusals.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/** The first key of `value` that `allowed` does not carry, or null. */
function unknownKey(value: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return key;
  }
  return null;
}

/**
 * Whether `value` is a scope id: a non-empty string, whitespace-only refused.
 * The validator returns the id as sent — it never trims or rewrites it.
 */
function isScopeId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * The one validator for a server-resolved {@link SkillTarget}, strict on
 * purpose: no partial acceptance and no silent fallback, mirroring
 * `validateConnectorPluginManifest`. Refuses, with a stable reason string
 * (what the route can surface verbatim, so a client can act on it):
 *
 * - `target-not-object` — not a plain object (an array, a string, `null`);
 * - `target-kind` — `kind` is not one of {@link SKILL_TARGET_KINDS};
 * - `target-unknown-key:<key>` — a key the kind's exact field set does not
 *   carry (a `built-in` with `workspaceId`, a `workspace` with `projectId`, …);
 * - `target-scope` — a missing, non-string, empty or whitespace-only
 *   `workspaceId` (or `projectId` for `project`);
 * - `target-owner` — a missing, non-string, empty or whitespace-only `ownerId`
 *   for `personal`.
 *
 * The first refusal wins in key order: plain object, then `kind`, then
 * unknown keys, then the scope ids. An accepted target is newly allocated and
 * carries exactly the kind's fields as sent.
 */
export function validateSkillTarget(value: unknown): SkillTargetValidation {
  if (!isRecord(value)) return { ok: false, reason: 'target-not-object' };
  const kind = value.kind;
  if (!(SKILL_TARGET_KINDS as readonly unknown[]).includes(kind)) return { ok: false, reason: 'target-kind' };
  const targetKind = kind as SkillTargetKind;
  const unknown = unknownKey(value, TARGET_KEYS[targetKind]);
  if (unknown !== null) return { ok: false, reason: `target-unknown-key:${unknown}` };

  if (targetKind === 'built-in') return { ok: true, target: { kind: 'built-in' } };
  const workspaceId = value.workspaceId;
  if (!isScopeId(workspaceId)) return { ok: false, reason: 'target-scope' };
  if (targetKind === 'workspace') return { ok: true, target: { kind: 'workspace', workspaceId } };
  if (targetKind === 'project') {
    const projectId = value.projectId;
    if (!isScopeId(projectId)) return { ok: false, reason: 'target-scope' };
    return { ok: true, target: { kind: 'project', workspaceId, projectId } };
  }
  const ownerId = value.ownerId;
  if (!isScopeId(ownerId)) return { ok: false, reason: 'target-owner' };
  return { ok: true, target: { kind: 'personal', workspaceId, ownerId } };
}

/**
 * The one validator for a client's {@link SkillTargetInput}: the same
 * strictness over the three client-chosen scopes (`built-in` is not a client
 * choice). Refuses, with a stable reason string:
 *
 * - `target-not-object` — not a plain object;
 * - `target-kind` — `kind` is not `workspace`, `project` or `personal`;
 * - `target-unknown-key:<key>` — a key the input kind does not carry. Every
 *   server-derived id is an unknown key here: `ownerId`, `workspaceId`,
 *   `installationId`, `objectKey`, `versionId`, `digest` — a client cannot
 *   pick one;
 * - `target-scope` — `project` without a non-empty string `projectId`.
 *
 * The first refusal wins in key order, and an accepted input is newly
 * allocated carrying exactly `kind` (and `projectId` for `project`).
 */
export function validateSkillTargetInput(value: unknown): SkillTargetInputValidation {
  if (!isRecord(value)) return { ok: false, reason: 'target-not-object' };
  const kind = value.kind;
  if (kind !== 'workspace' && kind !== 'project' && kind !== 'personal') {
    return { ok: false, reason: 'target-kind' };
  }
  const unknown = unknownKey(value, TARGET_INPUT_KEYS[kind]);
  if (unknown !== null) return { ok: false, reason: `target-unknown-key:${unknown}` };
  if (kind === 'project') {
    const projectId = value.projectId;
    if (!isScopeId(projectId)) return { ok: false, reason: 'target-scope' };
    return { ok: true, target: { kind: 'project', projectId } };
  }
  if (kind === 'personal') return { ok: true, target: { kind: 'personal' } };
  return { ok: true, target: { kind: 'workspace' } };
}

// ---------------------------------------------------------------------------
// Source vocabulary and provenance
// ---------------------------------------------------------------------------

/**
 * Where a package version can come from. `github`, `skills-sh` and
 * `skills-hub` are the three upstream providers (#1909–#1911 own each
 * provider's locator parsing); `manual` is a pasted SKILL.md; `bundled` ships
 * with Knowledge.
 */
export const SKILL_SOURCE_KINDS = ['github', 'skills-sh', 'skills-hub', 'manual', 'bundled'] as const;
export type SkillSourceKind = (typeof SKILL_SOURCE_KINDS)[number];

/**
 * Where one version was fetched from, as stored beside the immutable version.
 * Every locator is kept as supplied and sanitized, never parsed here — what a
 * GitHub URL or listing id means belongs to that provider's adapter. The
 * nullable fields say when a detail does not apply rather than inventing one.
 */
export interface SkillProvenance {
  source: SkillSourceKind;
  /** Sanitized locator as supplied (URL, owner/repo/path or listing id); null for manual/bundled. */
  locator: string | null;
  /** Resolved immutable upstream revision (commit SHA, tag or listing revision); null when not applicable. */
  revision: string | null;
  /** Skill folder path inside the source; null for a single pasted SKILL.md or a bundled package. */
  root: string | null;
  /** ISO-8601 time the version was fetched/staged; null for bundled. */
  fetchedAt: string | null;
}

// ---------------------------------------------------------------------------
// File descriptor vocabulary
// ---------------------------------------------------------------------------

/**
 * What a file inside a package is for, derived from its path: `SKILL.md` is
 * `skill-md`, `LICENSE` is `license`, `references/*` a `reference`,
 * `templates/*` a `template`, `assets/*` an `asset`, `scripts/*` a `script`,
 * `agents/openai.yaml` an `agent-config`, anything else safe is `other`. A
 * file kind is not a {@link SkillTaskRole} and carries no permission.
 */
export const SKILL_FILE_KINDS = ['skill-md', 'license', 'reference', 'template', 'asset', 'script', 'agent-config', 'other'] as const;
export type SkillFileKind = (typeof SKILL_FILE_KINDS)[number];

/**
 * One file of a package manifest: the descriptor the tree digest and the
 * later specs read. `path` is a POSIX path relative to the package root — no
 * leading `/`, no `..` segment, no backslash — and `sha256` is the lowercase
 * hex digest of the file's bytes. The tree digest algorithm itself belongs to
 * #1903.
 */
export interface SkillFileDescriptor {
  /** POSIX path relative to the package root: no leading `/`, no `..` segment, no backslash. */
  path: string;
  kind: SkillFileKind;
  /** UTF-8 byte length of the file. */
  size: number;
  /** Lowercase hex SHA-256 of the file bytes. */
  sha256: string;
  mediaType: string;
  executable: boolean;
}

// ---------------------------------------------------------------------------
// Review status vocabulary
// ---------------------------------------------------------------------------

/**
 * The five states a user-supplied version moves through (#1915). A version is
 * unavailable until `passed` and an explicit confirmation (#1916); this module
 * names the states only — no transitions or state machine live here.
 */
export const SKILL_REVIEW_STATUSES = ['pending', 'reviewing', 'passed', 'blocked', 'inconclusive'] as const;
export type SkillReviewStatus = (typeof SKILL_REVIEW_STATUSES)[number];

/** One entry's coverage verdict: a clean file, warnings only, a hard block, or incomplete coverage. */
export type SkillPreflightDisposition = 'allow' | 'warn' | 'block' | 'unreviewable';

/** Finding severity; `block` makes the package unavailable, `warning` leaves it reviewable. */
export type SkillPreflightSeverity = 'warning' | 'block';

/** A finding names a rule and a fixed message template — never a source excerpt, matched value or secret. */
export interface SkillPreflightFinding {
  rule: string;
  severity: SkillPreflightSeverity;
  message: string;
}

export interface SkillPreflightEntry {
  /**
   * The manifest path, or `redacted` when the path itself carried
   * a credential shape; use {@link manifestIndex} to map a redacted entry back
   * to its manifest descriptor.
   */
  path: string;
  /** 0-based index into the input manifest; keeps coverage one-to-one when a path is redacted. */
  manifestIndex: number;
  kind: SkillFileKind;
  /** Exactly one disposition per manifest entry. 'unreviewable' = coverage incomplete. */
  disposition: SkillPreflightDisposition;
  findings: SkillPreflightFinding[];
}

export interface SkillPreflightReport {
  policyVersion: string;
  /** The tree digest the report was produced for. */
  digest: string;
  /** False when any entry could not be fully inspected (missing/unreadable/opaque/unreviewable/corrupt). */
  complete: boolean;
  /** True when any hard block, any unreviewable entry, or any report-level block finding exists. */
  blocked: boolean;
  /** One per manifest entry, manifest order. */
  entries: SkillPreflightEntry[];
  /** Report-level findings such as digest-mismatch or manifest-duplicate. */
  reportFindings: SkillPreflightFinding[];
}

/** UTF-16 offsets within one manifest entry, end exclusive. */
export interface SkillReviewRange {
  manifestIndex: number;
  start: number;
  end: number;
}

export interface SkillPackageReviewResponse {
  versionId: string;
  digest: string;
  policyVersion: string;
  status: SkillReviewStatus;
  preflight: SkillPreflightReport | null;
  findings: { path: string; severity: 'warning' | 'block'; reason: string }[];
  coverage: {
    passiveImages: number[];
    planned: SkillReviewRange[];
    reviewed: SkillReviewRange[];
    complete: boolean;
  } | null;
  runCount: number;
  /** Earliest automatic retry. An explicit retry keeps this deadline. */
  retryAt: string | null;
}

// ---------------------------------------------------------------------------
// Task roles
// ---------------------------------------------------------------------------

/**
 * The kind of work a skill supports — distinct from file kind, agent identity
 * and access scope (the milestone contract). Scope controls access; a role
 * selects the kind of work. Matching and normalization semantics belong to
 * #1939 — this is only the vocabulary.
 */
export const SKILL_TASK_ROLES = ['documentation', 'handoff-backend', 'handoff-frontend', 'handoff-ui'] as const;
export type SkillTaskRole = (typeof SKILL_TASK_ROLES)[number];

/** Whether `value` is one of the four task roles. */
export function isSkillTaskRole(value: unknown): value is SkillTaskRole {
  return (SKILL_TASK_ROLES as readonly unknown[]).includes(value);
}

/**
 * Installation-level roles: non-empty, explicit, assigned by the installer —
 * never read from package bytes. A package assigned several roles shares one
 * installation.
 */
export interface SkillRoleAssignment {
  taskRoles: SkillTaskRole[];
}

/**
 * Per-request selection: one optional role. Absent means no role selected —
 * never an implicit package load, whatever the agent or the query says.
 */
export interface SkillRoleRequest {
  taskRole?: SkillTaskRole;
}

// ---------------------------------------------------------------------------
// Package error codes
// ---------------------------------------------------------------------------

/**
 * The closed list of stable kebab-case error codes the milestone's validators
 * and routes share, so a client can act on a refusal without parsing prose.
 * Later tasks extend this list in place; #1901 only names it.
 *
 * - `invalid-target` — a target or target input outside its field set;
 * - `invalid-source` — an unknown source kind or provenance;
 * - `invalid-manifest` — a package manifest that breaks the format;
 * - `invalid-name` — a package name that breaks the naming rule;
 * - `invalid-frontmatter` — a SKILL.md frontmatter block that does not parse;
 * - `invalid-encoding` — bytes that are not valid UTF-8 where text is required;
 * - `invalid-path` — a path with a leading `/`, a `..` segment or a backslash;
 * - `duplicate-path` — the same path twice in one package;
 * - `path-conflict` — two entries that cannot coexist (a file and a directory);
 * - `missing-skill-md` — a package with no SKILL.md;
 * - `duplicate-skill-md` — more than one SKILL.md in a package;
 * - `limit-exceeded` — a size, count or depth cap exceeded;
 * - `unsupported-entry` — an entry the format does not allow;
 * - `unsupported-file-type` — a file type the package may not carry;
 * - `digest-mismatch` — stored bytes do not match the recorded digest;
 * - `review-not-passed` — a version used before its review passed;
 * - `role-required` — a role was required and none was selected;
 * - `invalid-role` — a role assignment or selection that is not one of the four task roles — unknown name, wildcard or empty.
 */
export const SKILL_PACKAGE_ERROR_CODES = [
  'invalid-target', 'invalid-source', 'invalid-manifest', 'invalid-name', 'invalid-frontmatter',
  'invalid-encoding', 'invalid-path', 'duplicate-path', 'path-conflict', 'missing-skill-md',
  'duplicate-skill-md', 'limit-exceeded', 'unsupported-entry', 'unsupported-file-type',
  'digest-mismatch', 'review-not-passed', 'role-required', 'invalid-role',
] as const;
export type SkillPackageErrorCode = (typeof SKILL_PACKAGE_ERROR_CODES)[number];

// ---------------------------------------------------------------------------
// Manual skill imports (#1908)
// ---------------------------------------------------------------------------

/**
 * How long a manual-import reservation lives: the handle and every presigned
 * upload URL share one expiry, 15 minutes after the reservation.
 */
export const SKILL_MANUAL_IMPORT_TTL_SECONDS = 900;

/**
 * The largest pasted SKILL.md accepted, in UTF-8 bytes: 256 KiB. Must equal the
 * SKILL.md parser's own `SKILL_MD_MAX_BYTES` ceiling (the API's unit spec
 * asserts the two agree; this package stays buildless and cannot import the parser).
 */
export const SKILL_MANUAL_TEXT_MAX_BYTES = 262_144;

/**
 * How a manual package arrives: a pasted SKILL.md (`text`), one SKILL.md file
 * (`file`), a folder's files (`folder`), or a single `.zip` archive (`zip`).
 */
export const SKILL_MANUAL_IMPORT_FORMS = ['text', 'file', 'folder', 'zip'] as const;
export type SkillManualImportForm = (typeof SKILL_MANUAL_IMPORT_FORMS)[number];

/**
 * One manual-upload reservation request. A `text` reservation carries the
 * pasted SKILL.md in `text` and no files; `file`, `folder` and `zip` carry the
 * exact declared files (package path and byte size) the client is about to
 * upload with the presigned PUTs the response returns. `taskRoles` is the
 * explicit installation-level role assignment (normalized by the server,
 * non-empty subset of {@link SKILL_TASK_ROLES}).
 *
 * A `file`/`folder` upload carries no executable flag — the client declares no
 * mode, so those files are recorded non-executable; only a ZIP archive keeps
 * its Unix mode bits.
 */
export interface ReserveManualSkillImportRequest {
  workspaceId: string;
  /** The install scope the installer picked; never an owner, workspace or installation id inside it. */
  target: SkillTargetInput;
  taskRoles: string[];
  form: SkillManualImportForm;
  /** Form `text` only: the pasted SKILL.md (UTF-8, at most {@link SKILL_MANUAL_TEXT_MAX_BYTES} bytes). */
  text?: string;
  /** Form `file`/`folder`: the package's files; form `zip`: exactly one entry, the archive. */
  files?: { path: string; sizeBytes: number }[];
}

/** One presigned PUT the client performs before finalizing; the signature covers the declared content type and length. */
export interface SkillManualUploadTarget {
  /** Declared package path this object becomes at finalize; the object key is never returned outside `url`. */
  path: string;
  url: string;
  method: 'PUT';
  /** Send exactly these headers; the content type is the one the package tree would record. */
  headers: Record<string, string>;
  /** ISO-8601 instant the URL stops working — the reservation's own expiry. */
  expiresAt: string;
}

/**
 * The reservation handle: call `POST /v1/skills/imports/:importId/finalize`
 * before `expiresAt`. The handle is bound to the caller, target, declared
 * limits and expiry; it never carries an object key or bucket version id.
 */
export interface ReserveManualSkillImportResponse {
  importId: string;
  /** Echo of the validated target input, never the server-resolved scope ids. */
  target: SkillTargetInput;
  form: SkillManualImportForm;
  status: 'pending-upload';
  expiresAt: string;
  /** Empty for form `text` — the server stored the pasted bytes itself. */
  uploads: SkillManualUploadTarget[];
}

/** Finalize a manual import handle: the workspace the reservation was made in (a mismatch answers like a missing handle). */
export interface FinalizeSkillImportRequest {
  workspaceId: string;
  /** Required for changed bytes on a live installation. */
  updateInstallationId?: string;
}

/**
 * A staged package handle: one immutable version stored against an
 * installation, never enabled, activated or confirmed. The later import
 * dispatcher consumes it; no object key, bucket version id or stored
 * reservation snapshot is ever echoed back.
 */
export interface StagedSkillImportResponse {
  importId: string;
  status: 'staged';
  installationId: string;
  versionId: string;
  /** Lowercase hex SHA-256 of the package tree (the shared #1903 digest). */
  digest: string;
  /** The validated package name (`SKILL.md`'s declared `name`), the installation's canonical name. */
  name: string;
  fileCount: number;
  taskRoles: SkillTaskRole[];
  /** ISO-8601 instant the handle stops being usable for a later confirm/activation. */
  expiresAt: string;
}

/** Public projection only. Neither upstream bodies nor private object versions leave the server. */
export interface SkillImportPreview {
  name: string;
  provenance: SkillProvenance;
  repository: string | null;
  advertisedVersion: string | null;
  digest: string;
  sizeBytes: number;
  license: string | null;
  compatibility: string | null;
  warnings: string[];
  files: SkillFileDescriptor[];
  scripts: string[];
}

export interface SkillImportChoice {
  name: string;
  repository: string;
  revision: string;
  root: string;
}

export interface SkillImportStatusResponse {
  importId: string;
  source: SkillSourceKind;
  locator: string | null;
  status: 'queued' | 'choices' | 'selected' | 'ready' | 'failed' | 'staged';
  taskRoles: SkillTaskRole[];
  expiresAt: string;
  choices: SkillImportChoice[];
  preview: SkillImportPreview | null;
  errorCode: string | null;
  installationId: string | null;
  versionId: string | null;
}

/** Copy both values from the same library snapshot. Both are null before first activation. */
export interface SkillInstallationGuard {
  workspaceId: string;
  target: SkillTargetInput;
  expectedActiveVersionId: string | null;
  expectedActivatedAt: string | null;
}

export interface SkillVersionSelection extends SkillInstallationGuard {
  versionId: string;
  digest: string;
}

export interface ChangeSkillRolesRequest extends SkillInstallationGuard {
  confirmed: true;
  taskRoles: string[];
}

export interface SkillInstallationRemoval {
  installationId: string;
}

export interface ConfirmSkillInstallationRequest extends SkillVersionSelection {
  /** First activation assigns roles. Upgrades retain the installation's current roles. */
  taskRoles: string[];
}

export interface SkillInstallationSummary {
  /** Derived at import from this exact version. Absence disables automatic invocation. */
  invocation?: { description: string; explicitOnly: boolean; trigger?: string };
  installationId: string;
  name: string;
  target: SkillTarget;
  taskRoles: SkillTaskRole[];
  enabled: boolean;
  activeVersionId: string | null;
  activeDigest: string | null;
  activatedAt: string | null;
}

export interface SkillLibraryResponse {
  installations: SkillInstallationSummary[];
  /** Active view only. Omitted when all eligible results have been returned. */
  nextOffset?: number;
}

/** Metadata for the actual message audience. Legacy choices accompany the first page. */
export interface AssistantSkillChoices extends SkillLibraryResponse {
  shared: boolean;
  skills: { id: string; name: string; description: string; scope: 'personal' | 'workspace' | 'project' }[];
}

export interface SkillPackageSelection {
  activeVersionId: string;
  /** Exact stamp from discovery. Only release packages use null. */
  activatedAt: string | null;
  taskRole: SkillTaskRole;
}

export interface SkillPackageBody extends SkillPackageSelection {
  installationId: string;
  /** Exact SKILL.md as untrusted UTF-8 text. */
  text: string;
}

export interface SkillInstallationDetail extends SkillInstallationSummary {
  /** Active library metadata. A tool declaration grants no capabilities. */
  license?: string | null;
  compatibility?: string | null;
  declaresTools?: boolean;
  /** Reviewed active or bundled files only. Candidate inventories stay under versions. */
  files?: SkillFileDescriptor[];
  provenance?: SkillProvenance;
  /** Only the management view includes candidate metadata and the activation history. */
  versions?: {
    versionId: string;
    digest: string;
    createdAt: string;
    provenance: SkillProvenance;
    /** Array index identifies a file even if its display path was escaped or redacted. */
    files: SkillFileDescriptor[];
    reviewStatus: SkillReviewStatus | null;
    reviewPassed: boolean;
  }[];
  history?: {
    action: string;
    actorId: string | null;
    versionId: string | null;
    taskRoles: SkillTaskRole[];
    createdAt: string;
  }[];
}

export interface SkillFilePreview {
  file: SkillFileDescriptor;
  /** Escaped plain text. Binary files have no inline representation. */
  text: string | null;
  truncated: boolean;
}

export interface SkillVersionDiff {
  fromVersionId: string;
  toVersionId: string;
  changes: {
    path: string;
    status: 'added' | 'removed' | 'changed';
    before: SkillFilePreview | null;
    after: SkillFilePreview | null;
  }[];
  nextOffset: number | null;
}

// Isolated script protocol (#1926). Only Knowledge constructs a runner request.
export const SKILL_SCRIPT_INTERPRETERS = ['python3', 'node', 'sh'] as const;
export type SkillScriptInterpreter = (typeof SKILL_SCRIPT_INTERPRETERS)[number];

export const SKILL_SCRIPT_LIMITS = {
  maxArgs: 32, maxArgBytes: 4096, maxArgvBytes: 16_384, maxStdinBytes: 65_536,
  defaultTimeoutMs: 5000, maxTimeoutMs: 30_000,
  defaultOutputBytes: 16_384, maxOutputBytes: 65_536,
} as const;

export interface SkillScriptRequest {
  interpreter: SkillScriptInterpreter;
  digest: string;
  entry: SkillFileDescriptor;
  /** Complete, read-only package in manifest order, including entry. */
  resources: readonly { file: SkillFileDescriptor; bytes: Uint8Array }[];
  argv: readonly string[];
  stdin: string;
  timeoutMs: number;
  /** Independent byte budget for each stream. */
  outputBytes: number;
}

export const SKILL_SCRIPT_DENIALS = [
  'operator-disabled', 'workspace-disabled', 'explicit-required', 'scope-denied', 'stale-selection',
  'role-mismatch', 'review-required', 'entry-disabled', 'grant-required', 'invalid-input',
  'invalid-snapshot', 'unsupported-source', 'incompatible-shebang',
] as const;
export type SkillScriptDenial = (typeof SKILL_SCRIPT_DENIALS)[number];

/** Tenant ceiling only. Neither a path nor an invocation is authorized by this response. */
export interface SkillScriptCapability {
  operatorEnabled: boolean;
  workspaceEnabled: boolean;
  effective: boolean;
  reason: 'operator-disabled' | 'workspace-disabled' | null;
  /** Compare on every consent edit. Null until the first policy change. */
  revision: string | null;
}

export interface SkillScriptConsentStatus extends SkillScriptCapability {
  entryEnabled: boolean;
  granted: boolean;
  denial: SkillScriptDenial | null;
}

export interface SkillScriptInspection extends SkillScriptCapability {
  path: string;
  sha256: string;
  entryEnabled: boolean;
  interpreter: SkillScriptInterpreter | null;
  runnerConfigured: boolean;
  agents: { id: string; name: string }[];
  connections: { id: string; name: string }[];
}

/** Masked broker response for the caller only. Never persisted with tool calls. */
export type SkillScriptOutcome =
  | { status: 'cancelled' | 'duplicate' | 'budget' | 'unknown' }
  | SkillScriptResult<{ text: string; truncated: boolean }>;

export type SkillScriptAudience = { kind: 'private' } | { kind: 'workspace' } | { kind: 'document'; documentId: string };
export type SkillScriptRecipient = { kind: 'agent'; agentId: string } | { kind: 'mcp'; connectionId: string };

export interface SkillScriptStream {
  /** Untrusted prefix. The marker never consumes payload bytes. */
  bytes: Uint8Array;
  truncated: boolean;
}

export type SkillScriptResult<Stream = SkillScriptStream> =
  | { status: 'denied'; reason: SkillScriptDenial }
  | { status: 'unavailable'; reason: 'runtime-unavailable' | 'isolation-unavailable' }
  | ({ status: 'exit'; exitCode: number } | { status: 'timeout' }) & {
      stdout: Stream;
      stderr: Stream;
    };

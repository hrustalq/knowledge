import { ForbiddenException } from '@nestjs/common';
import type {
  NoteAuditInfo,
  NoteAuditStatus,
  NoteErrorAnalysis,
  NoteFindingGroup,
  NoteFindingKind,
  NoteFindingState,
  NoteFindingView,
  NoteReference,
  NoteReferenceKind,
  NoteReferenceOrigin,
} from '@knowledge/contracts';
import type { Principal } from '../auth/principal.js';
import { canSee, type AccessScope } from '../permissions/access-scope.js';
import type { PermissionService } from '../permissions/permission.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { NOTE_AUDIT_JOB, NOTE_RUN_PREFIX } from './notes.constants.js';

/**
 * What `GET /v1/notes/:id` adds to the note row (#1439, docs/features/88 §
 * Cross-workspace audit): the stored findings **re-authorized on every read**,
 * the references as stored, and a status derived — never trusted as stored.
 *
 * `note-audit.read.ts` stays the model-answer reader; this is the stored-row
 * one. Plain functions over a `Pick<PrismaService, …>`, so a spec builds them
 * by hand and the service hands it its own client.
 */

/**
 * A page as the state rule reads it: the visibility columns `canSee` needs and
 * the head the finding is re-checked against. No title — a title is read only
 * after the scope admits the page (`NoteFindingView.title`).
 */
export interface FindingDocument {
  id: string;
  projectId: string;
  path: string;
  restrictedBy: string[];
  archivedAt: Date | null;
  /** The default branch's head; null when the page has none yet. */
  headRevisionId: string | null;
}

/** A stored `note_findings` row, as the read loads it. */
interface FindingRow {
  id: string;
  workspaceId: string;
  projectId: string | null;
  documentId: string | null;
  revisionId: string | null;
  kind: string;
  quote: string | null;
  segmentIndex: number;
  createdAt: Date;
}

/** A stored `note_references` row, as the read loads it. */
interface ReferenceRow {
  id: string;
  noteId: string;
  origin: string;
  kind: string;
  label: string;
  segmentIndex: number | null;
  documentId: string | null;
  revisionId: string | null;
  url: string | null;
  createdAt: Date;
}

/** The note's own audit stamps, as the status derivation reads them. */
export interface NoteReadingNote {
  id: string;
  auditClaimedAt: Date | null;
  auditedAt: Date | null;
  /** The raw `notes.audit_skipped` jsonb; parsed fail-soft here. */
  auditSkipped: unknown;
  /** The raw `notes.error_analysis` jsonb; parsed fail-soft and re-authorized here (#1448). */
  errorAnalysis: unknown;
}

export interface NoteReadingsDeps {
  prisma: Pick<
    PrismaService,
    'noteFinding' | 'noteReference' | 'document' | 'documentBranch' | 'agentRun' | 'noteJob'
  >;
  permissions: Pick<PermissionService, 'scopeFor'>;
  /** `WEB_BASE_URL`, already trimmed of its trailing slashes. */
  webBaseUrl: string;
}

export interface NoteReadings {
  /**
   * The note's references, each page **re-authorized on this read** (#1446): a
   * page the owner can no longer open reads `withheld` — no id, no revision, no
   * link, the label kept — while `url`, `file` and `artifact` rows are returned
   * as stored.
   */
  references: NoteReference[];
  /** Grouped by workspace: a finding is always one workspace's. */
  findings: NoteFindingGroup[];
  audit: NoteAuditInfo;
  /**
   * The auditor's stored error analysis, re-authorized like a finding (#1448),
   * or null when no pass answered one, the column is malformed, or every
   * finding it cites is withheld from this reader now.
   */
  errorAnalysis: NoteErrorAnalysis | null;
}

/**
 * One stored finding's state against a **fresh** scope (docs/features/88 §
 * Cross-workspace audit: “re-checked on read, never trusted as stored”).
 *
 * - A finding with no `documentId` (a `gap`) is `current`: there is no page to
 *   re-check, and the closed set has no fifth value.
 * - `document === null` — gone, moved out of the workspace, or a workspace the
 *   caller may not load — is `withheld`.
 * - `!canSee(scope, document)` is `withheld`: a person removed from a
 *   workspace must not keep reading its pages through their own note.
 * - `archived` (the page opens but is archived) keeps its quote, title and
 *   link: archive is a visibility default, not an access boundary (doc 39).
 * - Otherwise the head decides: the cited revision is `current`, a moved head
 *   is `outdated`.
 */
export function findingStateFor(
  scope: AccessScope,
  finding: { documentId: string | null; revisionId: string | null },
  document: FindingDocument | null,
): NoteFindingState {
  if (finding.documentId === null) return 'current';
  if (document === null) return 'withheld';
  if (!canSee(scope, document)) return 'withheld';
  if (document.archivedAt !== null) return 'archived';
  return document.headRevisionId === finding.revisionId ? 'current' : 'outdated';
}

/**
 * The audit block of a note: the derived status, the last stamp and the
 * workspaces a capped pass did not read (#1439). Extracted in #1448 so a
 * re-audit's acknowledgement can answer the queued pass's state without paying
 * a detail's references, findings and per-workspace scope reads — the tool's
 * answer is a queue ack, and that is all it costs.
 */
export async function auditInfoOf(
  db: NoteReadingsDeps['prisma'],
  note: NoteReadingNote,
): Promise<NoteAuditInfo> {
  return {
    status: await statusOf(db, note),
    auditedAt: note.auditedAt?.toISOString() ?? null,
    skipped: skippedOf(note.auditSkipped),
  };
}

/**
 * The stored error analysis, fail-soft and re-authorized like a finding
 * (#1448, docs/features/88 § Cross-workspace audit).
 *
 * Parsed only when it is the whole shape — three non-blank strings and a
 * `findingIds` array of strings — and then reduced to the findings **this read
 * returned un-withheld**: a person removed from a workspace must not keep
 * reading its pages through their own note, and the analysis is a claim about
 * what those pages say. Anything malformed reads as absent; an analysis left
 * with no surviving citation reads `null`, never one without a reference. The
 * stored column is untouched — a re-audit replaces it, a read never rewrites it.
 */
function analysisOf(value: unknown, visible: ReadonlySet<string>): NoteErrorAnalysis | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.wentWrong !== 'string' || !row.wentWrong.trim()) return null;
  if (typeof row.cause !== 'string' || !row.cause.trim()) return null;
  if (typeof row.fix !== 'string' || !row.fix.trim()) return null;
  if (!Array.isArray(row.findingIds) || row.findingIds.some((id) => typeof id !== 'string')) return null;
  const findingIds = (row.findingIds as string[]).filter((id) => visible.has(id));
  if (findingIds.length === 0) return null;
  return { wentWrong: row.wentWrong, cause: row.cause, fix: row.fix, findingIds };
}

/**
 * The note's three read-only extras, composed in the order the doc names: the
 * stored rows, then **one scope per workspace per request** (cached for the
 * request), then one document read and one branch read per workspace, then the
 * derivation.
 *
 * A `scopeFor` that throws `ForbiddenException` is a workspace the person has
 * left: its findings read `withheld` and the rest of the note still answers —
 * the membership rule is never re-implemented here. Any other failure is an
 * outage and fails the read, as `scopeFor` everywhere does.
 *
 * The references share the same map (#1446): a page reference is re-checked
 * against its page's scope, so the same workspace is never resolved twice for
 * a note that has both a finding and a mention in it.
 */
export async function readNoteReadings(
  deps: NoteReadingsDeps,
  principal: Principal,
  note: NoteReadingNote,
): Promise<NoteReadings> {
  const [findings, references] = await Promise.all([
    deps.prisma.noteFinding.findMany({
      where: { noteId: note.id },
      orderBy: [{ workspaceId: 'asc' }, { createdAt: 'asc' }],
    }) as Promise<FindingRow[]>,
    deps.prisma.noteReference.findMany({
      where: { noteId: note.id },
      orderBy: { createdAt: 'asc' },
    }) as Promise<ReferenceRow[]>,
  ]);

  const byWorkspace = new Map<string, FindingRow[]>();
  for (const finding of findings) {
    const group = byWorkspace.get(finding.workspaceId);
    if (group) group.push(finding);
    else byWorkspace.set(finding.workspaceId, [finding]);
  }

  const scopes = new Map<string, AccessScope | null>();
  const groups: NoteFindingGroup[] = [];
  for (const [workspaceId, rows] of byWorkspace) {
    const scope = await scopeOf(deps.permissions, principal, workspaceId, scopes);
    groups.push({ workspaceId, findings: await viewsFor(deps, workspaceId, rows, scope) });
  }

  const referenceViews = await referenceViewsFor(deps, principal, references, scopes);
  const visible = new Set<string>();
  for (const group of groups) {
    for (const view of group.findings) if (view.state !== 'withheld') visible.add(view.findingId);
  }
  return {
    references: referenceViews,
    findings: groups,
    audit: await auditInfoOf(deps.prisma, note),
    errorAnalysis: analysisOf(note.errorAnalysis, visible),
  };
}

/** One page as the read loaded it, before the head is joined in. */
interface PageRow {
  id: string;
  projectId: string;
  path: string;
  restrictedBy: string[];
  archivedAt: Date | null;
  defaultBranch: string;
  title: string;
}

/** The one scope a workspace gets per request; null when the person has left it. */
async function scopeOf(
  permissions: NoteReadingsDeps['permissions'],
  principal: Principal,
  workspaceId: string,
  cache: Map<string, AccessScope | null>,
): Promise<AccessScope | null> {
  if (cache.has(workspaceId)) return cache.get(workspaceId) ?? null;
  let scope: AccessScope | null;
  try {
    scope = await permissions.scopeFor(principal, workspaceId);
  } catch (error) {
    // Only the membership refusal is a withheld workspace. Anything else is an
    // outage, and a read that swallowed it would report findings it could not
    // re-check as `current`.
    if (!(error instanceof ForbiddenException)) throw error;
    scope = null;
  }
  cache.set(workspaceId, scope);
  return scope;
}

/**
 * One workspace's views: the pages of its findings, the default branch's head
 * per page, then each finding's state. A workspace whose scope was refused
 * loads no document at all — nothing selects a page title for a page the scope
 * refused.
 */
async function viewsFor(
  deps: NoteReadingsDeps,
  workspaceId: string,
  rows: FindingRow[],
  scope: AccessScope | null,
): Promise<NoteFindingView[]> {
  const documentIds = [...new Set(rows.flatMap((row) => (row.documentId ? [row.documentId] : [])))];
  const pages =
    scope !== null && documentIds.length > 0
      ? ((await deps.prisma.document.findMany({
          where: { workspaceId, id: { in: documentIds } },
          select: {
            id: true,
            projectId: true,
            path: true,
            restrictedBy: true,
            archivedAt: true,
            defaultBranch: true,
            title: true,
          },
        })) as PageRow[])
      : [];

  const heads = new Map<string, string | null>();
  if (pages.length > 0) {
    const branches = await deps.prisma.documentBranch.findMany({
      where: { documentId: { in: pages.map((page) => page.id) } },
      select: { documentId: true, name: true, headRevisionId: true },
    });
    for (const page of pages) {
      // The default branch's head: a branch named `main` on most pages, and
      // every page names its own — the cited revision is compared to that.
      const head = branches.find((branch) => branch.documentId === page.id && branch.name === page.defaultBranch);
      heads.set(page.id, head?.headRevisionId ?? null);
    }
  }
  const pageOf = new Map(pages.map((page) => [page.id, page]));

  return rows.map((row) => {
    const page = scope !== null && row.documentId !== null ? (pageOf.get(row.documentId) ?? null) : null;
    const document = page ? toFindingDocument(page, heads.get(page.id) ?? null) : null;
    const state = scope === null ? 'withheld' : findingStateFor(scope, row, document);
    return viewOf(row, state, page, document, deps.webBaseUrl);
  });
}

function toFindingDocument(page: PageRow, headRevisionId: string | null): FindingDocument {
  return {
    id: page.id,
    projectId: page.projectId,
    path: page.path,
    restrictedBy: page.restrictedBy,
    archivedAt: page.archivedAt,
    headRevisionId,
  };
}

/**
 * One page reference as the read loads it: the visibility columns `canSee`
 * reads. No title and no head — a mention quotes nothing, and a page's link is
 * derived from its id.
 */
interface ReferencePageRow {
  id: string;
  workspaceId: string;
  projectId: string;
  path: string;
  restrictedBy: string[];
  archivedAt: Date | null;
  defaultBranch: string;
}

/**
 * The note's references, with every page re-authorized on this read (#1446,
 * docs/features/88 § Model). One document read for every page a reference
 * names, then one scope per workspace — the request's own cache, so a
 * workspace a finding already resolved is never resolved again.
 *
 * A page reference is `withheld` when the page is missing (deleted, moved out
 * of the workspace, or a project the teardown cascaded), when `scopeFor`
 * refused its workspace (the owner left), or when the fresh scope cannot open
 * it. `withheld` strips the ids and the link and keeps the note's own words:
 * `referenceId`, `noteId`, `origin`, `kind`, `label`, `segmentIndex`,
 * `createdAt`. An open page gets `<WEB_BASE_URL>/documents/<id>`, derived here
 * rather than stored — a base URL that moves must not rewrite rows.
 *
 * `url`, `file` and `artifact` rows are returned as stored; a URL reference's
 * link is the note's own text and needs no re-check.
 */
async function referenceViewsFor(
  deps: NoteReadingsDeps,
  principal: Principal,
  rows: ReferenceRow[],
  scopes: Map<string, AccessScope | null>,
): Promise<NoteReference[]> {
  const documentIds = [
    ...new Set(rows.flatMap((row) => (row.kind === 'page' && row.documentId !== null ? [row.documentId] : []))),
  ];
  const pages =
    documentIds.length > 0
      ? ((await deps.prisma.document.findMany({
          where: { id: { in: documentIds } },
          select: {
            id: true,
            workspaceId: true,
            projectId: true,
            path: true,
            restrictedBy: true,
            archivedAt: true,
            defaultBranch: true,
          },
        })) as ReferencePageRow[])
      : [];
  const pageOf = new Map(pages.map((page) => [page.id, page]));

  const views: NoteReference[] = [];
  for (const row of rows) {
    if (row.kind !== 'page' || row.documentId === null) {
      views.push(toReference(row));
      continue;
    }
    const page = pageOf.get(row.documentId) ?? null;
    const scope = page === null ? null : await scopeOf(deps.permissions, principal, page.workspaceId, scopes);
    if (page === null || scope === null || !canSee(scope, page)) {
      views.push({ ...toReference(row), documentId: null, revisionId: null, url: null });
      continue;
    }
    views.push({ ...toReference(row), url: `${deps.webBaseUrl}/documents/${page.id}` });
  }
  return views;
}

/**
 * The view. `withheld` strips everything but the shape: no `documentId`, no
 * `revisionId`, no title, no URL, no quote. The finding's `workspaceId`,
 * `findingId`, `kind`, `segmentIndex` and `projectId` stay — a project id is
 * not a link.
 */
function viewOf(
  row: FindingRow,
  state: NoteFindingState,
  page: PageRow | null,
  document: FindingDocument | null,
  webBaseUrl: string,
): NoteFindingView {
  const base = {
    findingId: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    kind: row.kind as NoteFindingKind,
    segmentIndex: row.segmentIndex,
    state,
  };
  if (state === 'withheld') {
    return { ...base, documentId: null, revisionId: null, title: null, url: null, quote: null };
  }
  return {
    ...base,
    documentId: row.documentId,
    revisionId: row.revisionId,
    title: page?.title ?? null,
    url: document ? `${webBaseUrl}/documents/${document.id}` : null,
    quote: row.quote,
  };
}

/**
 * The audit status, derived on every read — the ADR has no status column. The
 * order is the doc's: a held lease is `running` (a pass owns the note); else a
 * latest `note:` run that failed or was cancelled, or — when no run exists at
 * all — a fan-out whose job failed, is `failed`; else a stamped `audited_at`
 * is `ready`; else `none`, which is honest about a cycle that read nothing.
 */
async function statusOf(db: NoteReadingsDeps['prisma'], note: NoteReadingNote): Promise<NoteAuditStatus> {
  if (note.auditClaimedAt !== null) return 'running';
  const latest = await db.agentRun.findFirst({
    where: { subjectKey: `${NOTE_RUN_PREFIX}${note.id}` },
    orderBy: { createdAt: 'desc' },
    select: { status: true },
  });
  if (latest) {
    if (latest.status === 'failed' || latest.status === 'cancelled') return 'failed';
  } else if (await latestAuditJobFailed(db, note.id)) {
    return 'failed';
  }
  return note.auditedAt !== null ? 'ready' : 'none';
}

/** 3.3's `auditFailed` path: a fan-out that threw created no run, so only the job says so. */
async function latestAuditJobFailed(db: NoteReadingsDeps['prisma'], noteId: string): Promise<boolean> {
  const job = await db.noteJob.findFirst({
    where: { noteId, type: NOTE_AUDIT_JOB },
    orderBy: { createdAt: 'desc' },
    select: { status: true },
  });
  return job?.status === 'failed';
}

/** The stored workspaces a capped pass did not read; a malformed row reads as none, never as a guess. */
function skippedOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function toReference(row: ReferenceRow): NoteReference {
  return {
    referenceId: row.id,
    noteId: row.noteId,
    origin: row.origin as NoteReferenceOrigin,
    kind: row.kind as NoteReferenceKind,
    label: row.label,
    segmentIndex: row.segmentIndex,
    documentId: row.documentId,
    revisionId: row.revisionId,
    url: row.url,
    createdAt: row.createdAt.toISOString(),
  };
}

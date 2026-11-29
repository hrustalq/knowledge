import { ForbiddenException } from '@nestjs/common';
import type { NoteSegment } from '@knowledge/contracts';
import { WORKSPACE_READER, type Principal } from '../auth/principal.js';
import { canSee, type AccessScope, type VisibilityRow } from '../permissions/access-scope.js';
import type { PermissionService } from '../permissions/permission.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * A note's mentions: the URLs and file paths its masked transcript names, and
 * the rule that turns one of them into a page (#1446, docs/features/88 § Model).
 *
 * Extraction is **code, never a model call**: the text a person spoke is
 * already masked before it is stored, so a regex does the work with no spend,
 * no prompt and no `AiUsageOperation` the ADR does not name. Resolution is a
 * convenience, not a right — a page reaches a reference only when exactly one
 * page the owner can open carries that path today, so ambiguity leaves the row
 * a `file` instead of guessing which page the note meant.
 *
 * Plain functions over the reads they make, the `note-audit.scope.ts` shape: a
 * spec builds them by hand and the service/processor hand over their own
 * clients. The writer itself is `note-references.writer.ts` — these two files
 * keep extraction, resolution and the transaction boundary apart.
 */

/** The cap the ADR fixes as a module constant: its env list has no reference knob. */
export const MAX_MENTIONED_REFERENCES = 50;

/**
 * The one extension list this module knows: a token ending in one of these is
 * a file mention even without a `/`. Spelled once so the extractor and a reader
 * of it cannot disagree about what a file looks like.
 */
export const FILE_EXTENSIONS = [
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'md',
  'mdx',
  'yml',
  'yaml',
  'toml',
  'sql',
  'prisma',
  'css',
  'scss',
  'html',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'rb',
  'sh',
  'env',
  'txt',
  'pdf',
  'docx',
  'xlsx',
  'csv',
] as const;

const FILE_EXTENSION_SET: ReadonlySet<string> = new Set(FILE_EXTENSIONS);

/**
 * One URL-shaped token. `\b` keeps `см.https://…` from starting mid-word, and
 * the negated class ends the token at whitespace, an angle bracket, a quote or
 * a backtick — a URL inside `code spans` is still the URL, not the fence.
 */
const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;

/** Punctuation a sentence leaves on the end of a URL: `(…).`, `…,`, `…;`, `…]`. */
const URL_TRAILING_RE = /[.,;:!?)\]}]+$/;

/** The longest URL this module keeps; the contract's `label` is free text, not a transcript of everything. */
const MAX_URL_CHARS = 2_048;

/** Bracket and quote a token can be wrapped in: `(docs/x.md)`, `"README.md"`, `«путь»`. */
const TOKEN_LEADING_RE = /^[("'«\[]+/;
const TOKEN_TRAILING_RE = /[)"'»\].,;:!?]+$/;

/** One mention as the transcript carries it, before any page is looked up. */
export interface MentionedReference {
  kind: 'url' | 'file';
  /** The note's own words for it — the literal mention, never a page's title. */
  label: string;
  /** The transcript segment the mention sits in (`NoteSegment.i`). */
  segmentIndex: number;
}

/**
 * One `note_references` row a settled transcript writes, minus its note: the
 * writer adds `noteId`. `revisionId` is always null — a mention quotes nothing;
 * that field belongs to findings. `url` is stored only for a `url` mention; a
 * page's link is derived on read, so a moved base URL never rewrites a row.
 */
export interface MentionedReferenceRow {
  kind: 'page' | 'url' | 'file';
  label: string;
  segmentIndex: number;
  documentId: string | null;
  revisionId: null;
  url: string | null;
  origin: 'mentioned';
}

/** A page the resolution query returns: the visibility columns `canSee` reads, and nothing a person sees. */
interface PageCandidate extends VisibilityRow {
  id: string;
  workspaceId: string;
}

/**
 * The URLs and file paths a masked transcript names, deduped and capped, in
 * document order (#1446, decision 3).
 *
 * - A `url` is the token as written — trimmed of the sentence's trailing
 *   punctuation, capped at 2 048 characters.
 * - A `file` is a token with a `/` between path parts **or** a known extension.
 *   A bare word is not a file, and neither is `v1.2` (`.2` is no extension) or
 *   `e.g.` (`.g` is none).
 * - A token inside a URL span is skipped: `https://host/docs/a.md` is one URL
 *   mention, not a URL and a file.
 *
 * Dedupe is exact and case-sensitive on `(kind, label)`, keeping the first
 * `segmentIndex`; the cap is {@link MAX_MENTIONED_REFERENCES}. Segments are read
 * in `i` order — the stored transcript's own order, re-established here so a
 * row whose jsonb was written out of order still reads in document order.
 * Only `text` is scanned: a `speaker` label is a label, not speech.
 */
export function extractMentionedReferences(segments: readonly NoteSegment[] | null | undefined): MentionedReference[] {
  if (!segments || segments.length === 0) return [];
  const mentions: MentionedReference[] = [];
  const seen = new Set<string>();
  for (const segment of [...segments].sort((a, b) => a.i - b.i)) {
    if (typeof segment.text !== 'string' || segment.text === '') continue;
    const text = segment.text;
    const spans: Array<{ at: number; end: number }> = [];
    const found: Array<{ at: number; kind: 'url' | 'file'; label: string }> = [];
    for (const match of text.matchAll(URL_RE)) {
      const at = match.index ?? 0;
      const raw = match[0];
      const label = raw.replace(URL_TRAILING_RE, '').slice(0, MAX_URL_CHARS);
      spans.push({ at, end: at + raw.length });
      if (label !== '') found.push({ at, kind: 'url', label });
    }
    for (const match of text.matchAll(/\S+/g)) {
      const at = match.index ?? 0;
      const end = at + match[0].length;
      // A URL is one mention: a path inside it is not a second one.
      if (spans.some((span) => span.at < end && at < span.end)) continue;
      const label = match[0].replace(TOKEN_LEADING_RE, '').replace(TOKEN_TRAILING_RE, '');
      if (label === '' || !isFileLabel(label)) continue;
      found.push({ at, kind: 'file', label });
    }
    found.sort((a, b) => a.at - b.at);
    for (const { kind, label } of found) {
      if (mentions.length >= MAX_MENTIONED_REFERENCES) return mentions;
      const key = `${kind}\n${label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      mentions.push({ kind, label, segmentIndex: segment.i });
    }
  }
  return mentions;
}

/**
 * Whether a token is a file mention: a path with a `/` between two non-empty
 * parts, or a known extension on its last part. `docs/` and `/tmp` are neither
 * — a trailing slash names no file, and a leading one is not a path between
 * parts.
 */
function isFileLabel(label: string): boolean {
  const parts = label.split('/');
  if (parts.filter((part) => part !== '').length >= 2) return true;
  const base = parts.at(-1) ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return false;
  return FILE_EXTENSION_SET.has(base.slice(dot + 1).toLowerCase());
}

/**
 * The workspaces the owner may read right now, each with one fresh scope — the
 * auditor's own membership rule (`WORKSPACE_READER` over a live workspace), so
 * resolution and the audit agree on what "readable" means (#1446, decision 12).
 *
 * A `scopeFor` refusal is a workspace the person has left: it is dropped, not
 * fatal, and a page inside it is simply never offered. Any other error is an
 * outage and propagates — a resolution that swallowed it would silently
 * downgrade every page to a `file`.
 */
export async function readableWorkspaceScopes(
  db: Pick<PrismaService, 'workspaceMember'>,
  permissions: Pick<PermissionService, 'scopeFor'>,
  principal: Principal,
): Promise<Map<string, AccessScope>> {
  const members = await db.workspaceMember.findMany({
    where: { userId: principal.userId, ...WORKSPACE_READER, workspace: { deletedAt: null } },
    select: { workspaceId: true },
    orderBy: [{ createdAt: 'desc' }, { workspaceId: 'asc' }],
  });
  const scopes = new Map<string, AccessScope>();
  for (const { workspaceId } of members) {
    try {
      scopes.set(workspaceId, await permissions.scopeFor(principal, workspaceId));
    } catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
    }
  }
  return scopes;
}

/**
 * The rows a settled transcript writes: every mention, with a `file` promoted
 * to `page` only when exactly one page the owner can open carries its path
 * (#1446, decision 3).
 *
 * One `document.findMany` for every candidate label, over the readable
 * workspaces only; each page is then checked with `canSee`. Zero survivors or
 * several leave the row a `file` with no ids — a note that says
 * `docs/features/88-notes.md` twice in two workspaces names a path, not one of
 * the two pages, and picking one would put a page in the note's mouth. A `url`
 * is never resolved to a page: a link is the note's own text.
 *
 * A transcript with no mentions costs no read at all.
 */
export async function resolveMentionedReferences(
  db: Pick<PrismaService, 'workspaceMember' | 'document'>,
  permissions: Pick<PermissionService, 'scopeFor'>,
  principal: Principal,
  mentions: readonly MentionedReference[],
): Promise<MentionedReferenceRow[]> {
  if (mentions.length === 0) return [];
  const labels = [...new Set(mentions.flatMap((mention) => (mention.kind === 'file' ? [mention.label] : [])))];
  if (labels.length === 0) return unresolvedMentionedReferences(mentions);

  const scopes = await readableWorkspaceScopes(db, permissions, principal);
  const workspaceIds = [...scopes.keys()];
  const pages: PageCandidate[] =
    workspaceIds.length === 0
      ? []
      : await db.document.findMany({
          where: { workspaceId: { in: workspaceIds }, path: { in: labels } },
          select: { id: true, workspaceId: true, projectId: true, path: true, restrictedBy: true },
        });

  const survivors = new Map<string, string[]>();
  for (const page of pages) {
    const scope = scopes.get(page.workspaceId);
    if (!scope || !canSee(scope, page)) continue;
    const ids = survivors.get(page.path);
    if (ids) ids.push(page.id);
    else survivors.set(page.path, [page.id]);
  }

  return mentions.map((mention) => {
    const ids = mention.kind === 'file' ? (survivors.get(mention.label) ?? []) : [];
    const documentId = ids.length === 1 ? (ids[0] ?? null) : null;
    return {
      kind: documentId === null ? mention.kind : 'page',
      label: mention.label,
      segmentIndex: mention.segmentIndex,
      documentId,
      revisionId: null,
      url: mention.kind === 'url' ? mention.label : null,
      origin: 'mentioned',
    };
  });
}

/**
 * The same rows with no page looked up: what a note writes when its owner can
 * no longer be resolved (#1446, decision 9). A disabled account is not a failed
 * transcription — the transcript still settles, and its mentions stay the note's
 * words, unresolvable but readable.
 */
export function unresolvedMentionedReferences(mentions: readonly MentionedReference[]): MentionedReferenceRow[] {
  return mentions.map((mention) => ({
    kind: mention.kind,
    label: mention.label,
    segmentIndex: mention.segmentIndex,
    documentId: null,
    revisionId: null,
    url: mention.kind === 'url' ? mention.label : null,
    origin: 'mentioned',
  }));
}

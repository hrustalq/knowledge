import { embedLoneUrls } from '@knowledge/editor-schema/markdown';
import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { safeJson } from '../webhook-payload.js';
import { verifyRepoDelivery } from '../drift/pull-request-delivery.js';
import { safeFetch } from '../../common/safe-fetch.js';
import type { ConnectorCapabilities, ConnectorKind } from '@knowledge/contracts';
import { definedProperties } from '@knowledge/utils/defined-properties';
import { when } from '@knowledge/utils/when';
import { t } from '../../i18n/t.js';
import {
  blobUrl,
  downloadRepoArchive,
  githubHeaders,
  gitlabHeaders,
  resolveBranch,
  repoHost,
  repoSubdir,
} from './repo-archive.js';
import {
  connectorFetch,
  type ConnectorAdapter,
  type ConnectorContext,
  type ExternalAcl,
  type ExternalDocument,
  type ExternalGroupMember,
  type ExternalPrincipal,
  type ExternalRef,
  type OutboundDocument,
} from './connector.types.js';
import { githubRepoAcl, githubTeamMembers } from './github-acl.js';
import { repoSpecFiles, suggestSpecFiles, type RepoSpecFile } from './repo-specs.js';
import { apiSpecGlobs } from '@knowledge/contracts';
import { globToRegExp } from '../../common/glob.js';
import { parseMarkdown } from '../../common/frontmatter.js';

/**
 * Markdown in a git repository (docs/features/19).
 *
 * This is the adapter that covers an Obsidian vault, an mkdocs site or a
 * Docusaurus `docs/` folder: Obsidian has no server API, and a vault is exactly
 * a folder of markdown files, so there is nothing else to integrate with.
 *
 * The archive download it used to own now lives in `repo-archive.ts`, shared
 * with the codebase connector (docs/features/27). The one behavioural
 * consequence is where the filter happens: the shared download keeps every text
 * file it could read, and the `.md` filter moved here, to `markdownFiles()`.
 *
 * Push needs a host API, so it works for GitHub and GitLab and reports itself
 * unavailable elsewhere.
 *
 * API spec files (#78) named by the `apiSpecs` globs ride along as leaves of
 * the same path tree. Their external id is the path, like a page's; what
 * differs is `ExternalDocument.spec`, which makes the sync create a spec
 * document and deliver every later change by merge request. They are never
 * pushed (`ConnectorSyncService.push` skips them): the repository is a spec's
 * source of truth, and a bundled copy written back would replace its sources.
 */
@Injectable()
export class MarkdownGitAdapter implements ConnectorAdapter {
  readonly kind: ConnectorKind = 'markdown-git';
  readonly capabilities: ConnectorCapabilities = { pull: true, push: true, webhook: true, tree: true, acl: true };

  /** The repository's readers, the same for every page (#76) — see `github-acl.ts`. */
  permissions(ctx: ConnectorContext): Promise<ExternalAcl> {
    return githubRepoAcl(ctx);
  }

  groupMembers(ctx: ConnectorContext, group: ExternalPrincipal): Promise<ExternalGroupMember[]> {
    return githubTeamMembers(ctx, group);
  }


  async testConnection(
    ctx: ConnectorContext,
  ): Promise<{ ok: boolean; detail?: string; apiSpecSuggestions?: string[] }> {
    const files = await this.markdownFiles(ctx);
    const specs = await this.specFiles(ctx);
    const host = repoHost(ctx);
    const pushable = host.kind === 'github' || host.kind === 'gitlab';
    // Offered only while the connector names none: suggesting what is already
    // configured would be a list of things the dialog cannot do anything with.
    const suggestions = apiSpecGlobs(ctx.config).length
      ? []
      : suggestSpecFiles((await downloadRepoArchive(ctx)).files);
    return {
      ok: true,
      detail:
        `${files.size} markdown file(s)` +
        (specs.size ? `, ${specs.size} API spec(s)` : '') +
        (pushable ? '' : ' — this host is pull-only'),
      ...definedProperties({ apiSpecSuggestions: when(suggestions.length > 0, suggestions) }),
    };
  }

  async *list(ctx: ConnectorContext): AsyncIterable<ExternalRef> {
    const files = await this.markdownFiles(ctx);
    // Cached by `resolveBranch`, so this is free after the archive download
    // that `markdownFiles` just awaited.
    const branch = await resolveBranch(ctx);
    for (const [path, bytes] of files) {
      yield {
        externalId: path,
        title: titleFor(path, bytes),
        url: blobUrl(ctx, path, branch),
        // No per-file sha without an extra API call, so the content hash is the
        // version. It is exactly as good for change detection and costs nothing.
        version: hashBytes(bytes),
      };
    }
    for (const spec of (await this.specFiles(ctx)).values()) yield specRef(ctx, spec, branch);
  }

  /**
   * The folder structure, which was sitting in `externalId` all along.
   *
   * `list()` yields every `.md` file as a root, so a `docs/` tree imported as
   * one flat pile of siblings — the exact failure docs/features/26 was written
   * against, except here the hierarchy needed no API call to discover: it is
   * the path.
   *
   * A directory becomes a page only when it holds an index file (`README.md`,
   * `index.md` or `<dirname>.md`). One that does not is **transparent**: its
   * files hang from the nearest ancestor that has an index, which is the same
   * rule the staging layer already applies to a skipped parent. Inventing a
   * placeholder page per folder would put pages in the tree that do not exist
   * upstream, and pushing back would then have to invent files for them.
   */
  async *children(ctx: ConnectorContext, parent: ExternalRef | null): AsyncIterable<ExternalRef> {
    const markdown = await this.markdownFiles(ctx);
    const specs = await this.specFiles(ctx);
    const branch = await resolveBranch(ctx);
    const dir = parent ? dirOf(parent.externalId) : '';
    // A spec is a leaf in the same tree: never an index, so it hangs from the
    // nearest directory page exactly as a plain markdown file beside it would.
    const files = specs.size ? new Map([...markdown, ...[...specs.keys()].map((p) => [p, EMPTY] as const)]) : markdown;
    for (const path of childPathsOf(dir, files)) {
      const spec = specs.get(path);
      if (spec) {
        yield definedProperties({ ...specRef(ctx, spec, branch), parentExternalId: parent?.externalId });
        continue;
      }
      const bytes = files.get(path)!;
      yield definedProperties({
        externalId: path,
        title: titleFor(path, bytes),
        url: blobUrl(ctx, path, branch),
        version: hashBytes(bytes),
        parentExternalId: parent?.externalId,
        // An index file's directory may hold more; a plain leaf never does.
        hasChildren: isIndexPath(path) && childPathsOf(dirOf(path), files).length > 0,
      });
    }
  }

  async fetch(ctx: ConnectorContext, ref: ExternalRef): Promise<ExternalDocument> {
    const spec = (await this.specFiles(ctx)).get(ref.externalId);
    if (spec) {
      return {
        ref: { ...ref, version: spec.version },
        title: spec.title,
        markdown: spec.text,
        spec: { kind: spec.kind, syntax: spec.syntax },
        warnings: spec.warnings,
      };
    }

    const files = await this.markdownFiles(ctx);
    const bytes = files.get(ref.externalId);
    if (!bytes) throw new Error(t('error.connector.fileGone', { path: ref.externalId }, ctx.locale));

    const raw = Buffer.from(bytes).toString('utf8');
    const parsed = parseMarkdown(raw);
    const warnings: string[] = [];

    // Obsidian wiki-links resolve inside a vault and nowhere else. They are left
    // as written — rewriting them to page ids would need the whole vault
    // imported first — but the reader is told they will not resolve.
    const wikiLinks = raw.match(/\[\[[^\]]+\]\]/g);
    if (wikiLinks?.length) {
      warnings.push(
        `${wikiLinks.length} wiki-style [[link]](s) were kept as text — they point inside the source vault.`,
      );
    }

    return {
      ref,
      title: (typeof parsed.data.title === 'string' && parsed.data.title) || titleFor(ref.externalId, bytes),
      // A Figma link alone on a line is how a plain markdown file embeds a frame (#470).
      markdown: embedLoneUrls(parsed.body.trim()),
      frontmatter: { ...parsed.data, source: blobUrl(ctx, ref.externalId, await resolveBranch(ctx)) },
      warnings,
    };
  }

  async push(ctx: ConnectorContext, doc: OutboundDocument): Promise<ExternalRef> {
    const host = repoHost(ctx);
    const branch = await resolveBranch(ctx);
    const path = doc.ref?.externalId ?? this.pathFor(ctx, doc.title);
    const content = Buffer.from(doc.markdown, 'utf8').toString('base64');
    const message = `Update ${path} from the knowledge base`;

    if (host.kind === 'github') {
      const api = `https://api.github.com/repos/${host.owner}/${host.repo}/contents/${encodePath(path)}`;
      // GitHub's contents API needs the blob sha to update; its absence means create.
      // safeFetch rather than bare fetch: this probe dials a user-configured
      // host like every other call here, and was the one that skipped the guard.
      const existing = await safeFetch(
        `${api}?ref=${encodeURIComponent(branch)}`,
        { headers: githubHeaders(ctx), signal: ctx.signal },
        ctx.allowPrivate,
      );
      const sha = existing.ok ? ((await existing.json()) as { sha?: string }).sha : undefined;

      const res = (await (
        await connectorFetch(api, {
          method: 'PUT',
          headers: { ...githubHeaders(ctx), 'content-type': 'application/json' },
          signal: ctx.signal,
          body: JSON.stringify({ message, content, branch, sha }),
        }, ctx)
      ).json()) as { content?: { sha?: string; html_url?: string } };

      return {
        externalId: path,
        title: doc.title,
        url: res.content?.html_url ?? blobUrl(ctx, path, branch),
        version: res.content?.sha,
      };
    }

    if (host.kind === 'gitlab') {
      const project = encodeURIComponent(`${host.owner}/${host.repo}`);
      const api = `${host.origin}/api/v4/projects/${project}/repository/files/${encodeURIComponent(path)}`;
      const body = JSON.stringify({ branch, content: doc.markdown, commit_message: message });
      const headers = { ...gitlabHeaders(ctx), 'content-type': 'application/json' };

      // GitLab separates create from update by verb, and answers 400 when a
      // create collides — so update first and fall back to create.
      const updated = await safeFetch(
        api,
        { method: 'PUT', headers, signal: ctx.signal, body },
        ctx.allowPrivate,
      );
      if (!updated.ok) {
        await connectorFetch(api, { method: 'POST', headers, signal: ctx.signal, body }, ctx);
      }
      return { externalId: path, title: doc.title, url: blobUrl(ctx, path, branch) };
    }

    throw new Error(t('error.connector.publishGitOnly', {}, ctx.locale));
  }

  verifyWebhook(ctx: ConnectorContext, headers: Record<string, string>, rawBody: string): ExternalRef[] | null {
    const secret = ctx.webhookSecret;
    if (!secret) return null;

    // GitLab's shared token or GitHub's signature, compared in constant time.
    if (!verifyRepoDelivery(headers, rawBody, secret)) return null;

    const payload = safeJson(rawBody);
    const commits = (payload?.commits ?? []) as Array<{
      added?: string[];
      modified?: string[];
      removed?: string[];
    }>;
    const paths = new Set<string>();
    // A pushed spec file by its glob (#78). A pushed sibling it references is
    // not matched — the delivery names files, not bundles — so that change
    // waits for the next scheduled or manual sync, which re-bundles every spec.
    const specGlobs = apiSpecGlobs(ctx.config).map(globToRegExp);
    for (const commit of commits) {
      for (const p of [...(commit.added ?? []), ...(commit.modified ?? [])]) {
        if (p.toLowerCase().endsWith('.md') || specGlobs.some((g) => g.test(p))) paths.add(p);
      }
    }
    return [...paths].map((p) => ({ externalId: p, title: p }));
  }

  // --- internals ---

  /** The archive's markdown, under `subdir` when one is configured. */
  private async markdownFiles(ctx: ConnectorContext): Promise<Map<string, Uint8Array>> {
    const { files } = await downloadRepoArchive(ctx);
    const subdir = repoSubdir(ctx);

    const markdown = new Map<string, Uint8Array>();
    for (const [path, bytes] of files) {
      if (!path.toLowerCase().endsWith('.md')) continue;
      if (subdir && !path.startsWith(`${subdir}/`)) continue;
      markdown.set(path, bytes);
    }
    return markdown;
  }

  /** The connector's spec files (#78), bundled — empty unless it names `apiSpecs` globs. */
  private async specFiles(ctx: ConnectorContext): Promise<Map<string, RepoSpecFile>> {
    if (apiSpecGlobs(ctx.config).length === 0) return new Map();
    const { files } = await downloadRepoArchive(ctx);
    return repoSpecFiles(files, ctx.config, ctx.locale);
  }

  private pathFor(ctx: ConnectorContext, title: string): string {
    const subdir = repoSubdir(ctx);
    const slug =
      title
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80) || 'untitled';
    return subdir ? `${subdir}/${slug}.md` : `${slug}.md`;
  }
}

const EMPTY = new Uint8Array();

function specRef(ctx: ConnectorContext, spec: RepoSpecFile, branch: string): ExternalRef {
  // The bundle's hash, not the file's: a change to a referenced sibling is a
  // change to the spec, and the version is what the cheapest skip compares.
  return { externalId: spec.path, title: spec.title, url: blobUrl(ctx, spec.path, branch), version: spec.version };
}

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/**
 * The first `# heading`, else the filename. Frontmatter is skipped by hand
 * rather than with gray-matter: this reads a truncated prefix of the file, and
 * a half-delimited block would make the parser throw on a file that is fine.
 */
function titleFor(path: string, bytes: Uint8Array): string {
  let text = Buffer.from(bytes.subarray(0, 4096)).toString('utf8');
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3);
    if (end !== -1) text = text.slice(end + 4);
  }
  const heading = /^#\s+(.+)$/m.exec(text);
  if (heading) return heading[1].trim();
  const base = path.split('/').pop() ?? path;
  return base.replace(/\.md$/i, '').replace(/[-_]+/g, ' ');
}

function hashBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

/** `docs/platform/billing.md` → `docs/platform`; a root file → `''`. */
export function dirOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

/** The file that makes a directory a page rather than a transparent folder. */
function indexNamesFor(dir: string): string[] {
  const base = dir.slice(dir.lastIndexOf('/') + 1);
  const names = ['README.md', 'readme.md', 'index.md'];
  if (base) names.push(`${base}.md`);
  return names;
}

/** Is this path its own directory's index file? */
export function isIndexPath(path: string): boolean {
  const dir = dirOf(path);
  const name = path.slice(dir ? dir.length + 1 : 0);
  return indexNamesFor(dir).includes(name);
}

/** The index file of `dir`, or null when the directory is transparent. */
function indexOf(dir: string, files: Map<string, Uint8Array>): string | null {
  for (const name of indexNamesFor(dir)) {
    const candidate = dir ? `${dir}/${name}` : name;
    if (files.has(candidate)) return candidate;
  }
  return null;
}

/**
 * The refs that hang directly under `dir`: its non-index files, plus each
 * subdirectory's index file — recursing through subdirectories that have none,
 * so a transparent folder lifts its contents rather than hiding them.
 */
export function childPathsOf(dir: string, files: Map<string, Uint8Array>): string[] {
  const prefix = dir ? `${dir}/` : '';
  const ownIndex = indexOf(dir, files);
  const out: string[] = [];
  const subdirs = new Set<string>();

  for (const path of files.keys()) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    if (!rest) continue;
    const slash = rest.indexOf('/');
    if (slash === -1) {
      if (path !== ownIndex) out.push(path);
    } else {
      subdirs.add(`${prefix}${rest.slice(0, slash)}`);
    }
  }

  for (const sub of subdirs) {
    const subIndex = indexOf(sub, files);
    if (subIndex) out.push(subIndex);
    else out.push(...childPathsOf(sub, files));
  }
  return out.sort();
}

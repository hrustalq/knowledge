import { gitProviderOf, type CodeSubmodule } from '@knowledge/contracts';
import { DEFAULT_ARCHIVE_MAX_INFLATED_BYTES } from '../../common/unzip-bounded.js';
import { readCapped } from '../../common/read-capped.js';
import { connectorFetch, type ConnectorContext } from './connector.types.js';
import { downloadRepoArchiveAtCommit, githubHeaders, gitlabHeaders, repoHost, resolveBranch, type RepoArchive } from './repo-archive.js';
import { resolveHeadSha } from './repo-history.js';

const SHA = /^[0-9a-f]{40}$/i;
const MAX_MODULES = 32;
const MAX_DEPTH = 4;

/** Only a provider tree entry can pin a checkout. The manifest supplies the mount and remote. */
export function moduleEntries(text: string) {
  const modules: { path: string; url: string }[] = [];
  let entry: { path: string; url: string } | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      entry = undefined;
      if (/^\s*\[submodule\s+"[^"]+"\]/i.test(line)) {
        entry = { path: '', url: '' };
        modules.push(entry);
      }
    }
    const pair = /^\s*(path|url)\s*=\s*(?:"([^"]+)"|([^#;]+))/i.exec(line);
    if (!entry || !pair) continue;
    const value = (pair[2] ?? pair[3]).trim();
    if (pair[1].toLowerCase() === 'path') entry.path = value;
    else entry.url = value;
  }
  return modules.filter(({ path }) => path.length <= 1000 && !path.includes('\\') &&
    path.split('/').every(s => s && s !== '..' && s !== '.' && s !== '.git'));
}

/** Canonical HTTPS URL. Never pass an account credential to a host named by repository content. */
export function remoteUrl(raw: string, parent?: string): string | null {
  try {
    let value = raw.trim().replace(/^git@([\w.-]+):/, 'https://$1/').replace(/^ssh:\/\/git@/, 'https://');
    if (parent && /^\.\.?\//.test(value)) value = new URL(value, parent + '/').href;
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    const path = url.pathname.slice(1).replace(/\/+$/, '').replace(/\.git$/i, '');
    const parts = path.split('/');
    if (parts.length < 2 || parts.some(p => !/^[\w.-]+$/.test(p))) return null;
    if (gitProviderOf(url.hostname) === 'git') return null;
    if (url.hostname === 'github.com' && (parts.length !== 2 || url.port)) return null;
    if (parent && url.origin !== new URL(parent).origin && !['https://github.com', 'https://gitlab.com'].includes(url.origin)) return null;
    return url.origin + '/' + (url.hostname === 'github.com' ? path.toLowerCase() : path);
  } catch {
    return null;
  }
}

interface TreeEntry {
  path: string;
  type: string;
  mode: string;
  id?: string;
  sha?: string;
}

async function pins(ctx: ConnectorContext, sha: string, paths: string[]) {
  const host = repoHost(ctx);
  const result = new Map<string, string>();
  const headers = host.kind === 'github' ? githubHeaders(ctx) : gitlabHeaders(ctx);
  async function read<T>(url: string) {
    try {
      const response = await connectorFetch(url, { signal: ctx.signal, headers }, ctx);
      const body = await readCapped(response, 24 * 1024 * 1024);
      if (!body.whole) return null;
      return { data: JSON.parse(Buffer.from(body.bytes).toString('utf8')) as T, next: response.headers.get('x-next-page') };
    } catch {
      ctx.signal?.throwIfAborted();
      return null;
    }
  }
  function record(path: string, item: TreeEntry) {
    const commit = item.sha ?? item.id;
    if (item.mode === '160000' && item.type === 'commit' && commit && SHA.test(commit)) result.set(path, commit);
  }
  if (host.kind === 'github') {
    // Walk only the relevant tree objects. A recursive listing of a monorepo
    // can be truncated before any of its gitlinks, even on the first page.
    const cache = new Map<string, TreeEntry[]>();
    for (const path of paths) {
      let tree = sha;
      const segments = path.split('/');
      for (const [i, segment] of segments.entries()) {
        if (!cache.has(tree)) {
          if (cache.size >= 128) break;
          const response = await read<{ tree: TreeEntry[] }>('https://api.github.com/repos/' + host.path + '/git/trees/' + tree);
          cache.set(tree, response?.data.tree ?? []);
        }
        const entry = cache.get(tree)!.find(item => item.path === segment);
        if (!entry) break;
        if (i === segments.length - 1) record(path, entry);
        if (entry.type !== 'tree' || !entry.sha || !SHA.test(entry.sha)) break;
        tree = entry.sha;
      }
    }
  } else if (host.kind === 'gitlab') {
    const directories = new Set(paths.map(path => path.split('/').slice(0, -1).join('/')));
    for (const dir of directories) {
      for (let page = 1; page <= 50; page++) {
        const response = await read<TreeEntry[]>(host.origin + '/api/v4/projects/' + encodeURIComponent(host.path) +
          '/repository/tree?path=' + encodeURIComponent(dir) + '&per_page=100&ref=' + sha + '&page=' + page);
        if (!response) break;
        for (const item of response.data) record(item.path, item);
        if (!response.next) break;
      }
    }
  }
  return result;
}

/** Mount pinned children before resolving imports so a parent can import across a gitlink. */
export async function codeCheckout(root: ConnectorContext) {
  const headSha = await resolveHeadSha(root, await resolveBranch(root));
  if (!headSha || !SHA.test(headSha)) throw new Error('Could not resolve repository head');
  const archive = await downloadRepoArchiveAtCommit(root, headSha);
  return { ...await mountSubmodules(root, archive, headSha), headSha };
}

/** Publishing connectors reuse their downloaded tree. Never consult a moving ref for a missing pin. */
export async function mountSubmodules(root: ConnectorContext, parent: RepoArchive, headSha = parent.headSha) {
  const submodules: CodeSubmodule[] = [];
  const skippedPaths: string[] = [];
  const files = new Map<string, Uint8Array>();
  let remaining = root.archiveMaxBytes ?? DEFAULT_ARCHIVE_MAX_INFLATED_BYTES;
  const visit = async (ctx: ConnectorContext, sha: string, prefix: string, ancestors: Set<string>) => {
    const url = String(ctx.config.repoUrl);
    const archive = prefix ? await downloadRepoArchiveAtCommit({ ...ctx, archiveMaxBytes: remaining }, sha) : parent;
    if (archive.headSha && archive.headSha !== sha) throw new Error('Unexpected archive commit');
    for (const path of archive.skippedPaths ?? []) skippedPaths.push(prefix + path);
    for (const [path, bytes] of archive.files) {
      if (path.split('/').some(s => !s || s === '.' || s === '..') || path.includes('\\')) continue;
      remaining -= bytes.byteLength;
      files.set(prefix + path, bytes);
    }
    const manifest = archive.files.get('.gitmodules');
    if (!manifest) return;
    const entries = moduleEntries(Buffer.from(manifest).toString('utf8'));
    const paths = entries.slice(0, Math.max(0, MAX_MODULES - submodules.length)).map(entry => entry.path);
    const commits = SHA.test(sha) && paths.length ? await pins(ctx, sha, paths) : new Map<string, string>();
    const seen = new Set(ancestors).add(url + '@' + sha);
    for (const { path, url: raw } of entries) {
      const repoUrl = remoteUrl(raw, url);
      const commit = commits.get(path) ?? null;
      const module: CodeSubmodule = { path: prefix + path, repoUrl, commit, status: 'unavailable' };
      if (submodules.length >= MAX_MODULES) {
        if (submodules.length === MAX_MODULES) submodules.push({ ...module, status: 'limit' });
        break;
      }
      submodules.push(module);
      if (!repoUrl || !commit) continue;
      if (seen.has(repoUrl + '@' + commit)) {
        module.status = 'cycle';
        continue;
      }
      if (seen.size > MAX_DEPTH || remaining <= 0) {
        module.status = 'limit';
        continue;
      }
      const sameHost = new URL(repoUrl).origin === new URL(url).origin;
      const child = { ...ctx, config: { repoUrl }, credential: sameHost ? ctx.credential : null, allowPrivate: sameHost && ctx.allowPrivate };
      try {
        await visit(child, commit, module.path + '/', seen);
        module.status = 'indexed';
      } catch {
        ctx.signal?.throwIfAborted();
        // A private or deleted child must never be replaced by the tip of its branch.
      }
    }
  };
  await visit(root, headSha ?? '', '', new Set());
  root.signal?.throwIfAborted();
  return { files, submodules, skippedPaths };
}

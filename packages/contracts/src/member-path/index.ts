// Static routes take precedence over names at each level. The migration
// applies these same reservations during both backfill and insert.
export const projectReserved = new Set([
  'access', 'activity', 'agents', 'analytics', 'assistant', 'captures', 'chat', 'conflicts',
  'create', 'docs', 'documents', 'glossary', 'import', 'knowledge-health', 'memos',
  'merge-requests', 'notes', 'notifications', 'projects', 'qa', 'search', 'settings', 'setup',
  'skills', 'u', 'upload', 'workflows',
])
export const workspaceReserved = new Set([
  ...projectReserved, '403', '404', 'admin', 'api', 'assets', 'auth', 'forgot-password', 'login',
  'oauth', 'pub', 'reset-password', 's', 'signup', 'site-sign-in', 'verify-email',
])

export interface MemberWorkspace {
  workspaceId: string;
  name: string;
  slug: string;
}

export interface MemberProject {
  projectId: string;
  name: string;
  slug: string;
}

export interface MemberPath {
  origin?: string;
  workspace: string;
  project?: string;
  path: string;
}

/** Parse member links locally. Query and fragment never select a tenant or get passed to the API. */
export function parseMemberPath(input: string): MemberPath | undefined {
  const value = input.trim();
  if (!value.includes('/') && !value.includes('\\')) return;
  const bad = () => new Error('Use a member path such as /personal/network/documents.');
  if (value.startsWith('//') || value.includes('\\') || /[\u0000-\u001f]/.test(value)) throw bad();
  const absolute = /^https?:\/\//i.test(value);
  let origin: string | undefined;
  if (absolute) {
    if (!URL.canParse(value)) throw bad();
    const url = new URL(value);
    if (url.username || url.password) throw bad();
    origin = url.origin;
  }
  const raw = value.split(/[?#]/, 1)[0]!.replace(/^https?:\/\/[^/]+/i, '');
  const parts = raw.replace(/^\//, '').replace(/\/$/, '').split('/');
  let decoded: string[];
  try {
    decoded = parts.map(part => decodeURIComponent(part));
  } catch {
    throw bad();
  }
  if (decoded.some(s => !s || s === '.' || s === '..' || /[\\/?#\u0000-\u001f]/.test(s))) throw bad();
  const workspace = decoded.shift()!;
  if (workspaceReserved.has(workspace.toLowerCase())) throw bad();
  const project = decoded[0] && !projectReserved.has(decoded[0].toLowerCase()) ? decoded.shift() : undefined;
  return { origin, workspace, project, path: '/' + decoded.map(encodeURIComponent).join('/') };
}

function matches(id: string, item: { name: string; slug: string }, value: string, slugOnly: boolean, partial = false) {
  const query = value.trim().toLowerCase();
  if (id.toLowerCase() === query) return true;
  const slug = item.slug?.toLowerCase();
  if (slugOnly) return slug === query;
  const name = item.name.toLowerCase();
  return partial ? name.includes(query) || Boolean(slug?.includes(query)) : slug === query || name === query;
}

export interface MemberQuery {
  workspace?: string;
  project?: string;
  path?: MemberPath;
  partial?: boolean;
}

/** Both callers supply only authorized rows. A scoped slug never falls back to a display name. */
export async function memberProjects<P extends MemberProject>(
  workspaces: MemberWorkspace[],
  list: (workspace: MemberWorkspace) => Promise<P[]>,
  query: MemberQuery,
) {
  const selected = workspaces.filter(w =>
    (!query.workspace || matches(w.workspaceId, w, query.workspace, false)) &&
    (!query.path || matches(w.workspaceId, w, query.path.workspace, true)));
  if (!selected.length && (query.path || query.workspace)) throw new Error('No accessible workspace matches the selected path or workspace.');
  if (selected.length > 1 && (query.path || query.workspace)) throw new Error('Ambiguous workspace. Use a workspace path or ID.');
  const projects: (P & { workspaceId: string; workspaceName: string; workspaceSlug: string; memberPath: string })[] = [];
  for (const w of selected) {
    for (const p of await list(w)) {
      if (query.path?.project && !matches(p.projectId, p, query.path.project, true)) continue;
      if (query.project && !matches(p.projectId, p, query.project, false, query.partial)) continue;
      const prefix = '/' + encodeURIComponent(w.slug ?? w.workspaceId) + '/' + encodeURIComponent(p.slug ?? p.projectId);
      projects.push({ ...p, workspaceId: w.workspaceId, workspaceName: w.name, workspaceSlug: w.slug, memberPath: prefix });
    }
  }
  return { workspaces: selected, projects, path: query.path?.path ?? '/' };
}

export function uniqueProject<P>(projects: P[]): P {
  if (!projects.length) throw new Error('No accessible project matches. Check the project name or member URL.');
  if (projects.length !== 1) throw new Error('Ambiguous project name. Choose a workspace/project path or a project ID.');
  return projects[0]!;
}

/** Path segments constrain any explicit selector. Never override a conflicting workspace. */
export function memberQuery(workspace?: string, project?: string, path?: string): MemberQuery {
  const w = workspace && parseMemberPath(workspace);
  const p = project && parseMemberPath(project);
  const parsed = path && parseMemberPath(path);
  if (path && !parsed) throw new Error('Use a workspace/project path or a full member URL.');
  if ([w, p, parsed].filter(Boolean).length > 1) throw new Error('Supply only one member path.');
  const ref = w || p || parsed || undefined;
  if (p && !p.project) throw new Error('The member URL does not select a project.');
  return { workspace: w ? undefined : workspace, project: p ? undefined : project, path: ref };
}

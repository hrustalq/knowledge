import { inject, type InjectionKey } from 'vue'
import type { RouteLocationNormalized } from 'vue-router'

export interface PathScope {
  workspaceId: string
  workspaceSlug: string
  projectId: string | null
  projectSlug: string | null
  documentId: string | null
  documentSlug: string | null
}

declare module 'vue-router' {
  interface RouteMeta {
    scope?: PathScope
  }
}

export const ROUTE_SCOPE: InjectionKey<Readonly<PathScope> & {
  href: (path: string) => string
  projectPath: (projectId: string, path: string) => string
}> = Symbol('route-scope')

export function useRouteScope() {
  const scope = inject(ROUTE_SCOPE)
  if (!scope) throw new Error('Missing application route scope')
  return scope
}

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

export function isModulePath(path: string) {
  const first = path.split(/[/?#]/, 2)[1]
  return !first || workspaceReserved.has(first.toLowerCase())
}

/** Strip only the slug segments, preserving the query and fragment. */
export function memberPath(path: string): string {
  if (isModulePath(path)) return path
  const rest = path.replace(/^\/[^/?#]+/, '')
  const segment = rest.split(/[/?#]/, 2)[1]
  const local = segment && rest.startsWith('/') && !projectReserved.has(segment.toLowerCase())
    ? rest.slice(segment.length + 1) : rest
  return local.startsWith('/') ? local : '/' + local
}

/** Hierarchy shown in the navigation, never a URL to push. Project settings
 * sit under the roster even though the slug now precedes /settings. The
 * assistant keeps its selection in the URL while the same chat frame stays up. */
export function viewPath(route: Pick<RouteLocationNormalized, 'path' | 'params'>): string {
  const path = memberPath(route.path)
  if ('threadId' in route.params) return '/assistant'
  const project = route.params.projectSlug
  if (typeof project === 'string' && /^\/settings(?:\/|$)/.test(path)) {
    return '/settings/projects/' + encodeURIComponent(project) + path.slice('/settings'.length)
  }
  return path === '/settings' ? '/settings/projects' : path
}

/** Sections that can operate on one project or across the workspace. */
export function supportsProject(path: string) {
  return /^\/(?:documents|create|upload|import|qa|merge-requests|workflows|notes|memos)(?:[/?#]|$)/.test(path)
}

export function scopedPath(workspace: string, project: string | null, path: string): string {
  const prefix = '/' + encodeURIComponent(workspace) + (project ? '/' + encodeURIComponent(project) : '')
  return prefix + path.replace(/^\/(?=[?#]|$)/, '')
}

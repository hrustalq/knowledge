import { defineStore } from 'pinia'
import type { ListProjectsResponse, ProjectSummary } from '@knowledge/contracts'
import { apiQueryOptions, bindStoreQuery } from '@/shared/api/queries'
import { getWorkspaceId, setActiveProject } from '@/shared/api/api'
import { useDocumentsStore } from '@/stores/documents'
import { useSidebarNavStore } from '@/stores/sidebar-nav'

/**
 * A project-scoped store outside stores/ registers its `use…Store` here, at
 * module load, and switchProject rescopes it with the rest
 * (docs/architecture/11): a cross-cutting store never imports a feature. The
 * definition is registered, not an instance, so this is the same for every
 * request a server renders — and a store whose module never loaded has no
 * instance to rescope.
 */
const projectScoped = new Set<() => { rescope(): Promise<void> }>()
export function registerProjectScoped(useStore: () => { rescope(): Promise<void> }): void {
  projectScoped.add(useStore)
}

/** The route selects the project. Workspace routes leave it unset. */
export const useProjectsStore = defineStore('projects', {
  state: () => ({
    items: [] as ProjectSummary[],
    loaded: false,
    activeId: null as string | null,
  }),
  getters: {
    active(state): ProjectSummary | null {
      return state.items.find((p) => p.projectId === state.activeId) ?? null
    },
    activeName(): string | null {
      return this.active?.name ?? null
    },
  },
  actions: {
    /** `fresh` after a write the roster has not heard about through the live feed. */
    fetchList(opts: { fresh?: boolean } = {}): Promise<void> {
      // The rail, the breadcrumbs and the page ask on mount in the same tick;
      // the query cache joins them onto one request (#279).
      const sidebar = useSidebarNavStore()
      return bindStoreQuery<ListProjectsResponse>(
        this,
        'list',
        this.queryClient,
        apiQueryOptions('/v1/projects', { query: { workspaceId: getWorkspaceId() } }),
        (res) => {
          // A one-project roster is a choice with one option, so the first
          // load opens the rail on its pages (#671). Only the first: a roster
          // that shrinks to one mid-session leaves the rail where it is.
          if (!this.loaded && res.projects.length === 1) sidebar.land('pages')
          this.items = res.projects
          this.loaded = true
        },
        opts,
      )
    },
    /**
     * Switch scope in place. Unlike a workspace switch this does *not* reload
     * the app: nothing project-scoped is cached outside the documents store
     * (search sends its filters explicitly, the live subscription is keyed on
     * the workspace), and a reload would tear down the sidebar mid-animation.
     *
     * Callers own navigation, because the right answer depends on where they
     * are: a document route now points outside the new scope, a settings route
     * does not care. The rail always ends up inside the project you just chose.
     */
    async switchProject(projectId: string | null) {
      if (projectId === this.activeId) return
      this.activeId = projectId
      setActiveProject(projectId)
      const sidebar = useSidebarNavStore()
      if (projectId) sidebar.openPages()
      else sidebar.back()
      // The workflow roster (17) and the templates (#69) are project-scoped
      // too, so they rescope alongside the page tree rather than offering
      // chains and templates that would write into the project you just left.
      // The glossary does not: the page being read picks its terms (#702).
      await Promise.all([
        useDocumentsStore().rescope(),
        ...[...projectScoped].map((useStore) => useStore().rescope()),
      ])
    },
  },
})

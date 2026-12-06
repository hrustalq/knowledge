/**
 * The commands the ⌘P palette runs (#1620), as data: the id, the copy keys for
 * the label and the search synonyms, the icon, and the permission gate the
 * command shares with the button it stands for.
 *
 * The catalogue is closed and client-side on purpose: the palette is a jump,
 * not a control panel, and every entry here already has a route or a store the
 * shell keeps loaded. A command whose surface this caller cannot reach is
 * **absent**, never disabled — the same rule the rail and the settings rows
 * follow, which is why the availability check is a plain predicate with a spec
 * rather than something only a mounted dialog can answer.
 */
import type { Component } from 'vue'
import { FilePlus2, FolderPlus, GitPullRequestArrow, LayoutTemplate, Search, Upload } from 'lucide-vue-next'

/** Who may run a command: an authoring act needs `workspace:contribute`, a jump does not. */
export type QuickNavActionGate = 'contribute' | 'always'

export interface QuickNavActionDef {
  /** Stable id: the row's `action:<id>` key, the runner map's key and the spec's handle. */
  id: string
  /** i18n key of the label; an existing key wherever one already says the right thing. */
  labelKey: string
  /** i18n key of one localized line of synonyms in both scripts — search data, not UI copy. */
  keywordsKey: string
  icon: Component
  gate: QuickNavActionGate
  /**
   * Where the command lands, when it navigates. Never drawn on a row: the
   * palette's `All` scope reads it to drop the destination the command already
   * offers (Merge requests appears once), and the component pushes the same
   * string, so a row's effect cannot drift from what it dedupes.
   */
  to?: string
}

/**
 * Every command the palette can offer, in the order the `Actions` section
 * lists them: the ways to start work first, then the review queue and content
 * search, which every role reaches.
 */
export const QUICK_NAV_ACTIONS: readonly QuickNavActionDef[] = [
  { id: 'new-page', labelKey: 'nav.newPage', keywordsKey: 'nav.quickNav.keywords.newPage', icon: FilePlus2, gate: 'contribute', to: '/create' },
  {
    id: 'new-page-template',
    labelKey: 'templates.gallery.title',
    keywordsKey: 'nav.quickNav.keywords.newPageTemplate',
    icon: LayoutTemplate,
    gate: 'contribute',
  },
  { id: 'import', labelKey: 'home.actions.import', keywordsKey: 'nav.quickNav.keywords.import', icon: Upload, gate: 'contribute', to: '/upload' },
  {
    id: 'new-project',
    labelKey: 'nav.newProject',
    keywordsKey: 'nav.quickNav.keywords.newProject',
    icon: FolderPlus,
    gate: 'contribute',
    to: '/projects/new',
  },
  {
    id: 'merge-requests',
    labelKey: 'nav.mergeRequests',
    keywordsKey: 'nav.quickNav.keywords.mergeRequests',
    icon: GitPullRequestArrow,
    gate: 'always',
    to: '/merge-requests',
  },
  {
    id: 'search-content',
    labelKey: 'nav.quickNav.action.searchContent',
    keywordsKey: 'nav.quickNav.keywords.searchContent',
    icon: Search,
    gate: 'always',
  },
]

/** The commands this caller may run, in catalogue order. */
export function availableQuickNavActions({ canContribute }: { canContribute: boolean }): QuickNavActionDef[] {
  return QUICK_NAV_ACTIONS.filter((action) => action.gate === 'always' || canContribute)
}

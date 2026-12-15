import type { ConnectionNamespace } from '@knowledge/contracts'

/**
 * The connect flow's namespace tree (#1687): a GitLab group tree or a GitHub
 * account list, read one level per request. These are the pure decisions the
 * tree and the step make, kept out of the components so the web unit harness
 * — which stubs `.vue` — can pin them.
 */

/**
 * A namespace's path segments: its id split on `/`, empty segments dropped.
 * A GitLab `full_path` answers its group and subgroup (`['acme', 'platform']`);
 * a GitHub login or org is one segment. The tree renders this above the list,
 * never as a link — an intermediate group is reached through the tree.
 */
export function crumbs(id: string): string[] {
  return id
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
}

/**
 * A row's identity inside the tree: the level it was read from plus the node's
 * own id. Expansion state is keyed through this so a provider that ever
 * answers one id under two parents cannot expand a row from another level.
 * It is presentation state only — the API is asked with `node.id` verbatim.
 */
export function nodeKey(parent: string | null, id: string): string {
  return parent === null ? id : `${parent}/${id}`
}

/**
 * Whether a row draws an expander. `hasChildren` is proved upstream, never
 * guessed (docs/features/91 § Discovery): a leaf must render none, and the
 * tree never probes a level the person did not ask for.
 */
export function drawsExpander(node: Pick<ConnectionNamespace, 'hasChildren'>): boolean {
  return node.hasChildren === true
}

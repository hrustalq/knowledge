import type { DocumentNavItem } from '@knowledge/contracts'

/** The page's ancestors' titles, root first; below a hidden or missing parent it stops. */
export function pageTrail(page: DocumentNavItem, byId: ReadonlyMap<string, DocumentNavItem>): string | null {
  const titles: string[] = []
  const seen = new Set<string>([page.documentId])
  let parentId = page.parentId
  while (parentId && !seen.has(parentId)) {
    const parent = byId.get(parentId)
    if (!parent) break
    seen.add(parentId)
    titles.unshift(parent.title)
    parentId = parent.parentId
  }
  return titles.length ? titles.join(' / ') : null
}

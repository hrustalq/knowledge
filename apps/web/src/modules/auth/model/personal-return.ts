import type { Router } from 'vue-router'
import { UUID_RE } from '@knowledge/contracts/ids'
import { isOtherApp, ownPath } from '@/shared/utils/own-path'

/** Preserve a bookmark across signup or verification. Admission, workspace
 * access and the destination's own checks still run on the way back. */
export function registrationReturn(router: Router, raw: unknown) {
  const path = ownPath(raw, '')
  if (!path || isOtherApp(path) || /[\\\r\n\t]/.test(path)) return
  const target = router.resolve(path)
  if (target.meta.public || target.matched.some(record => record.redirect)) return
  if (new URL(path, 'https://local.invalid').pathname !== target.path) return
  // ID-only bookmarks resolve their workspace after identity checks.
  const id = /^\/(?:documents|(?:settings\/)?projects)\/([^/]+)/.exec(target.path)?.[1]
  if (id && id === target.params.id && UUID_RE.test(id)) return target.fullPath
  if (target.meta.personal || target.params.workspaceSlug || target.meta.independent) return target.fullPath
}

/** Only a personal page can be the target of the optional interview. */
export function personalReturn(router: Router, raw: unknown, notesEnabled: boolean) {
  const path = registrationReturn(router, raw)
  if (!path) return
  const target = router.resolve(path)
  if (!target.meta.personal) return
  if (target.matched.some(record => record.path.endsWith('/notes') || record.path.endsWith('/notes/:id'))) {
    if (!notesEnabled || target.query.tab === 'memos') return
  }
  return path
}

import type { Router } from 'vue-router'
import { isOtherApp, ownPath } from '@/shared/utils/own-path'

/** Signup and verification can resume personal pages before a workspace exists. */
export function personalReturn(router: Router, raw: unknown) {
  const path = ownPath(raw, '')
  if (!path) return
  const target = router.resolve(path)
  if (target.meta.personal && !target.params.workspaceSlug) return target.fullPath
}

/** Keep a workspace bookmark while applying. Only resolve its membership after admission. */
export function registrationReturn(router: Router, raw: unknown) {
  const path = ownPath(raw, '')
  if (!path || isOtherApp(path) || /[\\\r\n\t]/.test(path)) return
  const target = router.resolve(path)
  if (target.meta.public || target.matched.some(record => record.redirect)) return
  if (new URL(path, 'https://local.invalid').pathname !== target.path) return
  if (target.meta.personal || target.params.workspaceSlug) return target.fullPath
}

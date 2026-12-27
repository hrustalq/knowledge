import type { Router } from 'vue-router'
import { ownPath } from '@/shared/utils/own-path'

/** Signup and verification can resume personal pages before a workspace exists. */
export function personalReturn(router: Router, raw: unknown) {
  const path = ownPath(raw, '')
  if (!path) return
  const target = router.resolve(path)
  if (target.meta.personal && !target.params.workspaceSlug) return target.fullPath
}

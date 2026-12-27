import { createPinia } from 'pinia'
import { describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '@/stores/auth'
import { useFeaturesStore } from '@/stores/features'
import { usePermissionsStore } from '@/stores/permissions'
import { useWorkspacesStore } from '@/stores/workspaces'
import { personalReturn, registrationReturn } from '@/modules/auth'
import { createRouter, installAuthGuard } from './index'

function session() {
  const pinia = createPinia()
  const router = createRouter()
  for (const record of router.getRoutes()) if (record.components) record.components.default = {}
  const auth = useAuthStore(pinia)
  auth.$patch({ loaded: true, me: {
    mode: 'session', userId: 'person', memberships: [], notesEnabled: true, emailVerified: true,
  } })
  const reads = [
    vi.spyOn(useWorkspacesStore(pinia), 'fetchList'),
    vi.spyOn(useFeaturesStore(pinia), 'ensureLoaded'),
    vi.spyOn(usePermissionsStore(pinia), 'ensureLoaded'),
  ]
  installAuthGuard(router, pinia)
  return { auth, router, reads }
}

describe('personal entry', () => {
  it('keeps verification and admission ahead of the offer, then returns once with the query and fragment', async () => {
    const { router, auth, reads } = session()
    const target = '/notes/note?source=mail#summary'
    auth.$patch({ registration: {}, me: { emailVerificationRequired: true, emailVerified: false } })
    await router.push(target)
    expect(router.currentRoute.value.path).toBe('/auth/registration')
    auth.registration = null
    await router.push(target)
    expect(router.currentRoute.value.path).toBe('/verify-email')
    expect(router.currentRoute.value.query.redirect).toBe(target)
    auth.$patch({ me: { emailVerified: true } })
    await router.push(target)
    expect(router.currentRoute.value.path).toBe('/setup/personal')
    expect(router.currentRoute.value.query.redirect).toBe(target)
    await router.replace(target)
    expect(router.currentRoute.value.fullPath).toBe(target)
    await router.push('/settings/profile')
    expect(router.currentRoute.value.path).toBe('/settings/profile')
    for (const read of reads) expect(read).not.toHaveBeenCalled()
  })

  it.each([
    '/documents/962e7f2c-0dfc-49cc-998e-e4d7ed696132/edit?branch=mine#intro',
    '/projects/962e7f2c-0dfc-49cc-998e-e4d7ed696132',
    '/settings/projects/962e7f2c-0dfc-49cc-998e-e4d7ed696132/policies',
  ])('preserves the ID bookmark %s through verification without a personal offer', async target => {
    const { router, auth, reads } = session()
    auth.$patch({ me: { emailVerificationRequired: true, emailVerified: false } })
    await router.push(target)
    expect(router.currentRoute.value.path).toBe('/verify-email')
    expect(router.currentRoute.value.query.redirect).toBe(target)
    expect(personalReturn(router, target, true)).toBeUndefined()
    for (const read of reads) expect(read).not.toHaveBeenCalled()
  })

  it('rejects unscoped names and creation pages as ID bookmarks', () => {
    const { router } = session()
    for (const path of ['/documents/anything', '/projects/new', '/settings/projects/foo/policies']) {
      expect(registrationReturn(router, path)).toBeUndefined()
    }
  })

  it('keeps an authenticated return and avoids demo reads for a platform admin without workspaces', async () => {
    const { router, reads, auth } = session()
    auth.$patch({ me: { isAdmin: true } })
    await router.push('/login?redirect=/settings/profile')
    expect(router.currentRoute.value.path).toBe('/setup/personal')
    await router.replace('/settings/profile')
    expect(router.currentRoute.value.path).toBe('/settings/profile')
    for (const read of reads) expect(read).not.toHaveBeenCalled()
  })

  it.each([
    ['/oauth/authorize?request=x', '/oauth/authorize'], ['/site-sign-in?site=x', '/site-sign-in'],
    ['/projects/new', '/setup/workspace'], ['/settings/security', '/setup/workspace'],
    ['/documents/anything', '/setup/workspace'], ['/old/notes', '/404'], ['/old/docs/documents/page', '/404'],
    ['/setup/personal?redirect=//outside.test', '/setup/workspace'],
  ])('never resolves a missing workspace for %s', async (path, expected) => {
    const { router, reads } = session()
    await router.push(path)
    expect(router.currentRoute.value.path).toBe(expected)
    for (const read of reads) expect(read).not.toHaveBeenCalled()
  })

  it('keeps OAuth and shared bookmarks out of the personal offer and rejects ambiguous targets', () => {
    const { router } = session()
    for (const path of ['/team/wiki/documents/page?revision=a#intro', '/oauth/authorize?request=x', '/site-sign-in?site=x']) {
      expect(registrationReturn(router, path)).toBe(path)
      expect(personalReturn(router, path, true)).toBeUndefined()
    }
    for (const path of [
      '//outside.test', '/\\outside.test', '/notes/..', '/notes/%2e%2e', '/notes/abc\\def', '/notes/\tx',
      '/admin/notes', '/auth/invitation', '/setup/personal', '/notes?tab=memos', ['/notes', '/settings/profile'],
    ]) expect(personalReturn(router, path, true)).toBeUndefined()
    expect(personalReturn(router, '/notes', false)).toBeUndefined()
    expect(personalReturn(router, '/settings/profile?edit=1#contact', false)).toBe('/settings/profile?edit=1#contact')
  })
})

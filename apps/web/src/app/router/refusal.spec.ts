import { describe, expect, it } from 'vitest'
import { createPinia } from 'pinia'
import { useFeaturesStore } from '@/stores/features'
import type { WorkspaceAction } from '@knowledge/contracts'
import { createRouter, refusal } from './index'

// #1299: an admin-only route refuses at the router, from the API's answer.
const router = createRouter()
const auth = { verificationPending: false } as Parameters<typeof refusal>[1]
const features = { isOn: () => true, purposeAsked: true } as unknown as Parameters<typeof refusal>[2]
const as = (...held: WorkspaceAction[]) =>
  ({ allows: (a: WorkspaceAction) => held.includes(a) }) as unknown as Parameters<typeof refusal>[3]

describe('refusal', () => {
  it('sends a member without workspace:admin from an admin-only settings page to /403', () => {
    for (const path of ['/settings/security', '/settings/editing', '/settings/chat', '/analytics']) {
      expect(refusal(router.resolve(path), auth, features, as('workspace:view', 'workspace:contribute')), path).toEqual({ path: '/403' })
      expect(refusal(router.resolve(path), auth, features, as('workspace:admin')), path).toBeNull()
    }
  })

  it('keeps workflow deep links independent of private setup readiness (#2028)', () => {
    const sections = useFeaturesStore(createPinia())
    const member = as('workspace:view', 'workspace:contribute')
    const route = router.resolve('/workflows')
    for (const choice of [
      { hidden: true, status: 'enabled' },
      { hidden: false, status: 'missing-prerequisite', reason: 'workflow' },
    ]) {
      const person = { ...auth, capabilities: [{ capabilityId: 'workflows', ...choice }] }
      expect(refusal(route, person, sections, member)).toBeNull()
      sections.disabled = ['workflows']
      expect(refusal(route, person, sections, member)).toEqual({ path: '/' })
      sections.disabled = []
    }
  })

  it('leaves a page every member reads open', () => {
    // `/settings/features` is here because it carries the person's own notes
    // switch (#1594); its workspace form gates itself in the page.
    for (const path of ['/settings/ai', '/settings/connectors', '/settings/publishing', '/settings/general', '/settings/features']) {
      expect(refusal(router.resolve(path), auth, features, as('workspace:view')), path).toBeNull()
    }
  })
})

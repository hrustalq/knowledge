import { beforeEach, expect, it, vi } from 'vitest'
import { declineSetup, setupOffer } from './personal-setup'

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }))
vi.mock('@/shared/api/queries', () => ({ api }))
const draft = { id: 'a', state: 'in-progress', revision: 'r1', updatedAt: '' } as const

beforeEach(() => {
  vi.resetAllMocks()
  api.get.mockResolvedValue({ userId: 'owner' })
})

it('reads personal summaries without starting a draft or disturbing a confirmed plan', async () => {
  for (const state of ['skipped', 'completed', 'applying', 'needs-attention', 'awaiting-approval']) {
    api.get.mockResolvedValueOnce({ attempts: [{ state }] })
    expect(await setupOffer()).toBeUndefined()
  }
  api.get.mockResolvedValueOnce({ attempts: [draft, { state: 'skipped' }] })
  expect(await setupOffer()).toBeUndefined()
  api.get.mockRejectedValueOnce(new Error('offline'))
  expect(await setupOffer()).toBeUndefined()
  api.get.mockResolvedValueOnce({ attempts: [draft] })
  expect(await setupOffer()).toEqual({ draft })
  expect(api.post).not.toHaveBeenCalled()
  expect(api.patch).not.toHaveBeenCalled()
})

it('does not skip a newer draft found when another device wins creation', async () => {
  api.post.mockResolvedValueOnce(draft)
  await expect(declineSetup({}, 'owner')).rejects.toThrow()
  expect(api.patch).not.toHaveBeenCalled()
})

it('declines only the reviewed revision, even when it is stale', async () => {
  api.patch.mockRejectedValueOnce(new Error('stale'))
  await expect(declineSetup({ draft }, 'owner')).rejects.toThrow('stale')
  expect(api.patch).toHaveBeenCalledExactlyOnceWith('/v1/me/personalization/attempts/{attemptId}', {
    path: { attemptId: 'a' }, body: { revision: 'r1', action: 'skip', depth: 'explore' },
  })
  expect(api.post).not.toHaveBeenCalled()
})

it('cannot create a declined attempt for a replacement account', async () => {
  await expect(declineSetup({}, 'previous')).rejects.toThrow('Account changed')
  expect(api.post).not.toHaveBeenCalled()
  expect(api.patch).not.toHaveBeenCalled()
})

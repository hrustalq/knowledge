import { beforeEach, expect, it, vi } from 'vitest'
import { declineSetup, setupOffer } from './personal-setup'

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }))
vi.mock('@/shared/api/queries', () => ({ api }))
const draft = { id: 'a', state: 'in-progress', revision: 'r1', updatedAt: '' } as const
const skipped = { state: 'skipped' }

beforeEach(() => { vi.resetAllMocks() })

it('offers setup after Explore and resumes a newer draft without writing', async () => {
  for (const attempts of [[], [skipped]]) {
    api.get.mockResolvedValueOnce({ attempts, setupOfferDeclined: false })
    expect(await setupOffer()).toEqual({})
  }
  for (const state of ['not-started', 'in-progress', 'ready-for-review']) {
    const current = { ...draft, state }
    api.get.mockResolvedValueOnce({ attempts: [current, skipped], setupOfferDeclined: false })
    expect(await setupOffer()).toEqual({ draft: current })
  }
  expect(api.put).not.toHaveBeenCalled()
})

it('leaves completed and active plans alone and honors a decline from another device', async () => {
  for (const state of ['applying', 'needs-attention', 'awaiting-approval']) {
    api.get.mockResolvedValueOnce({ attempts: [{ state }, skipped], setupOfferDeclined: false })
    expect(await setupOffer()).toBeUndefined()
  }
  api.get.mockResolvedValueOnce({ attempts: [draft, { state: 'completed' }], setupOfferDeclined: false })
  expect(await setupOffer()).toBeUndefined()
  for (const attempts of [[], [draft]]) {
    api.get.mockResolvedValueOnce({ attempts, setupOfferDeclined: true })
    expect(await setupOffer()).toBeUndefined()
  }
  expect(api.put).not.toHaveBeenCalled()
})

it('can resume from older summaries without inferring a decline from history', async () => {
  api.get.mockResolvedValueOnce({ attempts: [draft, skipped] })
  expect(await setupOffer()).toEqual({ draft })
})

it('continues to the destination when summaries are unavailable', async () => {
  api.get.mockRejectedValueOnce(new Error('offline'))
  expect(await setupOffer()).toBeUndefined()
  api.get.mockResolvedValueOnce({})
  expect(await setupOffer()).toBeUndefined()
})

it('declines with one owner-checked write independent of any attempt', async () => {
  api.put.mockResolvedValueOnce({ setupOfferDeclined: true })
  await declineSetup('owner')
  expect(api.put).toHaveBeenCalledExactlyOnceWith('/v1/me/personalization/setup-offer', {
    body: { expectedUserId: 'owner' },
  })
  expect(api.get).not.toHaveBeenCalled()
})

it('never assumes a decline succeeded after a missing or changed account or an unconfirmed reply', async () => {
  await expect(declineSetup(undefined)).rejects.toThrow('Missing account')
  expect(api.put).not.toHaveBeenCalled()
  api.put.mockRejectedValueOnce(new Error('Account changed'))
  await expect(declineSetup('previous')).rejects.toThrow('Account changed')
  api.put.mockResolvedValueOnce({ setupOfferDeclined: false })
  await expect(declineSetup('owner')).rejects.toThrow('Decline not confirmed')
})

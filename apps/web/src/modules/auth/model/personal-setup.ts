import type { QuestionnaireAttemptSummary } from '@knowledge/contracts'
import { api } from '@/shared/api/queries'

export type SetupOffer = { draft?: QuestionnaireAttemptSummary }

/** Explore closes only that attempt. A completed plan or an explicit decline
 * retires automatic offers, even after a manual restart from Profile. */
export async function setupOffer(): Promise<SetupOffer | undefined> {
  try {
    const { attempts, setupOfferDeclined } = await api.get('/v1/me/personalization/attempts', { config: { timeout: 3000 } })
    if (setupOfferDeclined || !Array.isArray(attempts)) return
    if (attempts.some(row => row.state === 'completed')) return
    const draft = attempts.find(row => row.state !== 'skipped')
    if (draft && !['not-started', 'in-progress', 'ready-for-review'].includes(draft.state)) return
    return { draft }
  } catch {
    // An unavailable optional questionnaire must not block the destination.
    return
  }
}

/** The server checks the account shown when the offer opened on the write itself. */
export async function declineSetup(expectedUserId: string | undefined) {
  if (!expectedUserId) throw new Error('Missing account')
  const result = await api.put('/v1/me/personalization/setup-offer', { body: { expectedUserId } })
  if (result.setupOfferDeclined !== true) throw new Error('Decline not confirmed')
}

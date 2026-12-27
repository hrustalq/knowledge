import type { QuestionnaireAttemptSummary } from '@knowledge/contracts'
import { api } from '@/shared/api/queries'

const attemptsPath = '/v1/me/personalization/attempts'
export type SetupOffer = { draft?: QuestionnaireAttemptSummary }

/** A read never starts an attempt. A closed personal attempt retires the
 * automatic invitation, even if the person later opts back in from Profile. */
export async function setupOffer(): Promise<SetupOffer | undefined> {
  try {
    const { attempts } = await api.get(attemptsPath, { config: { timeout: 3000 } })
    if (!Array.isArray(attempts)) return
    if (attempts.some(row => row.state === 'completed' || row.state === 'skipped')) return
    const draft = attempts[0]
    if (draft && !['not-started', 'in-progress', 'ready-for-review'].includes(draft.state)) return
    return { draft }
  } catch {
    // An unavailable optional questionnaire must not block the destination.
    return
  }
}

/** Use the exact revision shown to the person. Starting an empty attempt
 * can race another device opening one. Never close that device's edits. */
export async function declineSetup({ draft }: SetupOffer, owner: string | undefined) {
  // With no draft ID the first write has no ownership precondition. Check
  // that another tab hasn't changed the signed-in account in the meantime.
  if (!owner || (await api.get('/v1/me')).userId !== owner) throw new Error('Account changed')
  const attempt = draft ?? await api.post(attemptsPath, { body: {} })
  if (!draft && attempt.state !== 'not-started') throw new Error('Draft changed')
  const result = await api.patch('/v1/me/personalization/attempts/{attemptId}', {
    path: { attemptId: attempt.id },
    body: { revision: attempt.revision, action: 'skip', depth: 'explore' },
  })
  if (result.state !== 'skipped') throw new Error('Skip not confirmed')
}

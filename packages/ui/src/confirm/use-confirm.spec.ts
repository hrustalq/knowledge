import { describe, expect, it } from 'vitest'
import { confirm, pendingConfirm, settleConfirm } from './use-confirm'

describe('confirmation lifetime', () => {
  const question = { title: 'Close?', action: 'Close' }

  it('dismisses the prompt when its owner goes away', async () => {
    const owner = new AbortController()
    const answer = confirm(question, owner.signal)
    owner.abort()
    expect(await answer).toBe(false)
    expect(pendingConfirm.value).toBeNull()
  })

  it('a previous owner cannot dismiss a new prompt', async () => {
    const owner = new AbortController()
    const first = confirm(question, owner.signal)
    const second = confirm(question)
    owner.abort()
    expect(await first).toBe(false)
    expect(await confirm(question, owner.signal)).toBe(false)
    expect(pendingConfirm.value).not.toBeNull()
    settleConfirm(true)
    expect(await second).toBe(true)
  })
})

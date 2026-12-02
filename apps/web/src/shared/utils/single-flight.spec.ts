import { describe, expect, it, vi } from 'vitest'
import { singleFlight } from './single-flight'

/** A promise the test settles by hand, so nothing here depends on a clock. */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('singleFlight', () => {
  it('runs the read once while it is out and answers every caller with its value', async () => {
    const read = deferred<string>()
    const fn = vi.fn(() => read.promise)
    const call = singleFlight(fn)

    const first = call()
    const second = call()
    expect(fn).toHaveBeenCalledTimes(1)
    expect(second).toBe(first)

    read.resolve('page')
    await expect(first).resolves.toBe('page')
    await expect(second).resolves.toBe('page')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('rejects every caller on a failure and frees the slot for the next call', async () => {
    const read = deferred<string>()
    const fn = vi.fn().mockReturnValueOnce(read.promise).mockResolvedValueOnce('second')
    const call = singleFlight(fn)

    const first = call()
    const second = call()
    read.reject(new Error('boom'))
    await expect(first).rejects.toThrow('boom')
    await expect(second).rejects.toThrow('boom')

    await expect(call()).resolves.toBe('second')
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('starts a fresh read once the previous one settled', async () => {
    const fn = vi.fn().mockResolvedValueOnce('one').mockResolvedValueOnce('two')
    const call = singleFlight(fn)

    await expect(call()).resolves.toBe('one')
    await expect(call()).resolves.toBe('two')
    expect(fn).toHaveBeenCalledTimes(2)
  })
})

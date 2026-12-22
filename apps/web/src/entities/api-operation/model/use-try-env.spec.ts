import { effectScope, nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryStorage } from '@/shared/utils/memory-storage.testing'
import { forgetSignedInStorage } from '@/shared/utils/signed-in-storage'
import { credentialSlots, useTryEnv } from './use-try-env'

const blank = { serverUrl: null, via: 'browser', token: '', apiKey: '', basicUser: '', basicPassword: '', headers: {}, query: {} }
const markers = { token: 'test-token', apiKey: 'test-key', basicUser: 'user', basicPassword: 'test-password' }

describe('useTryEnv', () => {
  let scope: ReturnType<typeof effectScope>
  beforeEach(() => {
    scope = effectScope()
    vi.stubGlobal('sessionStorage', new MemoryStorage())
    vi.stubEnv('SSR', false)
  })
  afterEach(() => {
    scope.stop()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('discards legacy credentials without restoring or storing a draft', async () => {
    sessionStorage.setItem('kn_try:doc1', JSON.stringify(markers))
    sessionStorage.setItem('kn_try:doc2', 'invalid')
    sessionStorage.setItem('other', 'keep')
    const env = scope.run(useTryEnv)!
    expect(env).toEqual(blank)
    Object.assign(env, markers, { via: 'proxy', serverUrl: 'https://orders.example.test' })
    await nextTick()
    expect(sessionStorage.length).toBe(1)
    expect(sessionStorage.getItem('other')).toBe('keep')
    expect(scope.run(useTryEnv)).toEqual(blank)
    expect(credentialSlots(env)).toEqual({ TOKEN: markers.token, API_KEY: markers.apiKey, BASIC_CREDENTIALS: btoa('user:test-password') })
    scope.stop()
    expect(env).toEqual({ ...blank, via: 'proxy', serverUrl: 'https://orders.example.test' })
  })

  it('clears live credentials at sign-out even when storage is blocked', () => {
    vi.stubGlobal('sessionStorage', { get length() { throw new Error('blocked') } })
    const env = scope.run(useTryEnv)!
    Object.assign(env, markers)
    env.headers.Authorization = 'test-authorization'
    env.query.key = 'test-query'
    forgetSignedInStorage()
    expect(env).toEqual(blank)
  })

  it('isolates server renders without touching browser storage', () => {
    vi.stubEnv('SSR', true)
    sessionStorage.setItem('kn_try:doc', 'untouched')
    Object.assign(useTryEnv(), markers)
    expect(useTryEnv()).toEqual(blank)
    expect(sessionStorage.getItem('kn_try:doc')).toBe('untouched')
  })
})

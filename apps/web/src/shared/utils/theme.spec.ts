import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryStorage } from './memory-storage.testing'
import { followSystemTheme, getThemePreference, setThemePreference, toggleTheme, useThemePreference } from './theme'

// Exercise the preference subscribers without mounting the profile or setup dialog.
vi.mock('vue', async importOriginal => ({
  ...await importOriginal<typeof import('vue')>(),
  onMounted: (read: () => void) => read(),
}))

describe('device theme preference', () => {
  beforeEach(() => {
    let dark = false
    const classList = { contains: () => dark, toggle: (_name: string, value: boolean) => { dark = value } }
    const media = Object.assign(new EventTarget(), { matches: false })
    vi.stubEnv('SSR', false)
    vi.stubGlobal('localStorage', new MemoryStorage())
    vi.stubGlobal('document', { documentElement: { classList } })
    vi.stubGlobal('window', Object.assign(new EventTarget(), { matchMedia: () => media }))
    setThemePreference('system')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('updates both open controls even when the new preference resolves to the same colours', () => {
    const profile = useThemePreference()
    const setup = useThemePreference()
    expect(profile.value).toBe('system')
    setThemePreference('light')
    expect(profile.value).toBe('light')
    expect(setup.value).toBe('light')
    expect(document.documentElement.classList.contains('dark')).toBe(false)
    toggleTheme()
    expect(profile.value).toBe('dark')
    expect(setup.value).toBe('dark')
    setThemePreference('system')
    expect(localStorage.getItem('kn_theme')).toBeNull()
    expect(setup.value).toBe('system')
  })

  it('reflects a manual choice in another tab without writing it back', () => {
    followSystemTheme()
    const setup = useThemePreference()
    localStorage.setItem('kn_theme', 'dark')
    const write = vi.spyOn(localStorage, 'setItem')
    window.dispatchEvent(Object.assign(new Event('storage'), { key: 'kn_theme' }))
    expect(setup.value).toBe('dark')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(write).not.toHaveBeenCalled()
  })

  it('keeps a manual choice for this page even when storage rejects the write', () => {
    vi.stubGlobal('localStorage', { getItem: () => 'light', setItem() { throw new Error('blocked') } })
    const setup = useThemePreference()
    expect(setup.value).toBe('light')
    setThemePreference('dark')
    expect(getThemePreference()).toBe('dark')
    expect(setup.value).toBe('dark')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
  })
})

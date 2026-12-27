import { onMounted, onScopeDispose, readonly, ref, type Ref } from 'vue'

/**
 * #1040: the theme is a setting (profile settings), not a top-bar toggle, and
 * it follows the device unless someone chose. `system` stores nothing — the
 * pre-paint script in index.html reads an absent `kn_theme` as "ask the
 * device" — and `followSystemTheme` keeps an open page in step with it.
 */
export type ThemePreference = 'system' | 'light' | 'dark'

const THEME_KEY = 'kn_theme'
const darkQuery = (): MediaQueryList => window.matchMedia('(prefers-color-scheme: dark)')
const preference = ref<ThemePreference | null>(null)
let pageOnly: ThemePreference | undefined

// A preference can change without a colour change (e.g. System → Light).
// Read it after mount so server and client render the same initial controls.
export function useThemePreference() {
  onMounted(() => { preference.value = getThemePreference() })
  return readonly(preference)
}

export function getThemePreference(): ThemePreference {
  if (import.meta.env.SSR) return 'system'
  if (pageOnly) return pageOnly
  try {
    const stored = localStorage.getItem(THEME_KEY)
    return stored === 'light' || stored === 'dark' ? stored : 'system'
  } catch {
    return 'system'
  }
}

function applyDark(dark: boolean): void {
  if (document.documentElement.classList.contains('dark') === dark) return
  document.documentElement.classList.toggle('dark', dark)
  // Rendered diagrams and syntax themes need an explicit signal on a colour change.
  for (const listener of listeners) listener(dark)
}

function applyPreference(pref: ThemePreference) {
  preference.value = pref
  applyDark(pref === 'system' ? darkQuery().matches : pref === 'dark')
}

export function setThemePreference(pref: ThemePreference): void {
  if (import.meta.env.SSR) return
  try {
    if (pref === 'system') localStorage.removeItem(THEME_KEY)
    else localStorage.setItem(THEME_KEY, pref)
    pageOnly = undefined
  } catch {
    pageOnly = pref
  }
  applyPreference(pref)
}

/** Called once on the client: a device switching to dark mode switches the app while it is on `system`. */
export function followSystemTheme(): void {
  if (import.meta.env.SSR) return
  darkQuery().addEventListener('change', (e) => {
    if (getThemePreference() === 'system') applyDark(e.matches)
  })
  window.addEventListener('storage', event => {
    if (event.key !== THEME_KEY && event.key !== null) return
    applyPreference(getThemePreference())
  })
}

/** Dark/light toggle (the public reader's). The initial class is set pre-paint by an inline script in index.html. */
export function toggleTheme(): void {
  if (import.meta.env.SSR) return
  setThemePreference(document.documentElement.classList.contains('dark') ? 'light' : 'dark')
}

type Listener = (dark: boolean) => void
const listeners = new Set<Listener>()

/**
 * Reactive theme state. Observes the class as well as our own toggle, so it
 * stays correct if the class is set by the pre-paint script or devtools.
 */
export function useTheme(): { isDark: Ref<boolean> } {
  const isDark = ref(
    !import.meta.env.SSR && typeof document !== 'undefined'
      ? document.documentElement.classList.contains('dark')
      : false,
  )
  if (import.meta.env.SSR) return { isDark }

  const listener: Listener = (dark) => {
    isDark.value = dark
  }
  listeners.add(listener)

  const observer = new MutationObserver(() => {
    isDark.value = document.documentElement.classList.contains('dark')
  })
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })

  onScopeDispose(() => {
    listeners.delete(listener)
    observer.disconnect()
  })

  return { isDark }
}

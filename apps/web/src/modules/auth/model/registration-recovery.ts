// Read the initial fragment in the client entry before Vue Router snapshots
// the URL for history and navigation tracking. Never set it during SSR.
const key = 'kn:registration-recovery'
let proof = ''

// Capture runs before the router waits for the session and locale. The
// browser can freeze a page in that interval, before the form even mounts.
function discardCachedProof(event: PageTransitionEvent) {
  if (event.persisted) clearRegistrationRecovery()
}

export function captureRegistrationRecovery() {
  const { pathname, search, hash } = window.location
  if (pathname === '/reset-password' && hash && (hash.startsWith('#kr_') || search === '?registration=1')) {
    history.replaceState(history.state, '', pathname + search)
  }
  if (pathname !== '/reset-password' || search !== '?registration=1') {
    clearRegistrationRecovery()
    return
  }
  window.addEventListener('pagehide', discardCachedProof)
  proof = /^#kr_[a-f0-9]{64}$/.test(hash) ? hash.slice(1) : ''
  try {
    // A fresh visit (including a malformed link) must never borrow the
    // last mailbox's proof. Only a reload of the cleaned page can resume.
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
    if (!hash && navigation?.type === 'reload') proof = sessionStorage.getItem(key) ?? ''
    if (proof) sessionStorage.setItem(key, proof)
    else sessionStorage.removeItem(key)
  } catch {
    // Storage blocked: the original link still works until this page reloads.
  }
}

export function takeRegistrationRecovery() {
  const token = proof
  proof = ''
  return token
}

// A second email link in the same tab may change only the fragment.
// Capture it ahead of the router's popstate listener, even without storage.
export function onRegistrationFragment(receive: (token: string) => void) {
  const { pathname, search } = window.location
  function changed() {
    if (location.pathname !== pathname || location.search !== search || !location.hash) return
    captureRegistrationRecovery()
    receive(takeRegistrationRecovery())
  }
  // A cached page also keeps its mounted form, including entered fields.
  function leaving(event: PageTransitionEvent) {
    if (event.persisted) receive('')
  }
  window.addEventListener('pagehide', leaving)
  window.addEventListener('popstate', changed, true)
  return () => {
    window.removeEventListener('pagehide', leaving)
    window.removeEventListener('popstate', changed, true)
  }
}

export function clearRegistrationRecovery() {
  proof = ''
  window.removeEventListener('pagehide', discardCachedProof)
  try {
    sessionStorage.removeItem(key)
  } catch {
    // No reload copy when storage is blocked.
  }
}

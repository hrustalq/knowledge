// Keep the credential in this tab through password and external SSO redirects.
// No server-rendered path, referrer or login return URL receives it.
export const invitationPath = '/auth/invitation'
const key = 'kn:invitation'

export function invitationToken() {
  try {
    return sessionStorage.getItem(key) ?? ''
  } catch {
    // A blocked tab store means there is no invitation to resume after reset.
    return ''
  }
}

export function takeInvitation() {
  const { hash, search } = window.location
  if (hash || search) {
    history.replaceState(history.state, '', invitationPath)
    clearInvitation()
    if (search || !/^#ki_[a-f0-9]{64}$/.test(hash)) return ''
    sessionStorage.setItem(key, hash.slice(1))
  }
  return invitationToken()
}

export function clearInvitation() {
  sessionStorage.removeItem(key)
}

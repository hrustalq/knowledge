// Auth store: resolves /v1/me once per app instance (per SSR request / per
// client load) and drives router guards + nav state. The session itself is an
// HttpOnly cookie the API sets and clears (#650); nothing here can read it.
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { defineStore } from 'pinia'
import type {
  AuthMethod,
  AuthSessionResponse,
  Locale,
  MeResponse,
  SsoDiscoverResponse,
  SsoProvidersResponse,
  WorkspaceRole,
} from '@knowledge/contracts'
import { api, fetchApi, isApiRequestError } from '@/shared/api/queries'
import { getWorkspaceId, setActiveWorkspace } from '@/shared/api/api'
import { clearPwaCaches } from '@/shared/utils/pwa'
import { forgetSignedInStorage } from '@/shared/utils/signed-in-storage'

/**
 * #650 migration: a tab signed in before the session became an HttpOnly cookie
 * still has the token in localStorage. Hand it to the API once as a bearer, so
 * it comes back as the cookie, then forget it. A network failure keeps it for
 * the next load; an answer (live or dead session) drops it.
 */
// ponytail: one-release bridge; delete with POST /v1/auth/session-cookie once a session TTL (30 days) has passed after the release that ships it
async function adoptLegacySession(): Promise<void> {
  let token: string | null = null
  try {
    token = localStorage.getItem('kn_token')
  } catch {
    return
  }
  if (!token) return
  try {
    await api.post('/v1/auth/session-cookie', { config: { headers: { Authorization: `Bearer ${token}` } } })
  } catch (e) {
    if (!(isApiRequestError(e) && e.status === 401)) return
  }
  try {
    localStorage.removeItem('kn_token')
  } catch {
    /* storage went away; nothing left to forget */
  }
}

export const useAuthStore = defineStore('auth', {
  state: () => ({
    me: null as MeResponse | null,
    /** Login names the request. On a fresh load /me only confirms a restricted session. */
    registration: null as { id?: string } | null,
    /** /v1/me has been attempted (success or 401). */
    loaded: false,
    /** No conclusive answer about the HttpOnly cookie on this visit. */
    sessionUnknown: false,
  }),
  getters: {
    authenticated: (s) => s.me !== null,
    /** AUTH_MODE=none — no login UI, full access. */
    isDev: (s) => s.me?.mode === 'dev',
    /** Platform admins and dev can see workspaces without a membership. */
    needsWorkspace: (s) => s.me?.mode === 'session' && !s.me.isAdmin && s.me.memberships.length === 0,
    /** How the current session was opened (#75); null for an API key or the dev principal. */
    authMethod: (s): AuthMethod | null => s.me?.authMethod ?? null,
    /**
     * AUTH_REQUIRE_VERIFIED_EMAIL is on and this address is unconfirmed: the API
     * refuses everything but /me, logout and resend, so the app is a single
     * card until the mailed link is followed (docs/features/41).
     */
    verificationPending: (s) => !!s.me && s.me.emailVerificationRequired && !s.me.emailVerified,
    /**
     * The caller's role in the active workspace ('admin' for dev/platform
     * admins), to show as a label. Never a permission: those are the API's
     * answers, read through `usePermission` (#1299).
     */
    roleLabel(): WorkspaceRole | null {
      if (!this.me) return null
      if (this.me.mode === 'dev' || this.me.isAdmin) return 'admin'
      return this.me.memberships.find((m) => m.workspaceId === getWorkspaceId())?.role ?? null
    },
  },
  actions: {
    async ensureLoaded() {
      if (this.loaded) return
      if (!import.meta.env.SSR) await adoptLegacySession()
      try {
        this.adopt(await fetchApi(this.queryClient, '/v1/me', undefined, { fresh: true }))
      } catch (e) {
        if (isApiRequestError(e) && e.status === 403 && e.details?.reason === 'registrationRequired') {
          this.registration = {}
        } else if (!(isApiRequestError(e) && e.status === 401)) {
          this.sessionUnknown = true
          console.error('auth: /v1/me failed', e)
        }
        this.me = null
      }
      this.loaded = true
    },
    /** Re-resolve /v1/me after a change the principal carries (rename, key rotation). */
    async reload() {
      try {
        this.adopt(await fetchApi(this.queryClient, '/v1/me', undefined, { fresh: true }))
      } catch {
        /* the caller's own change already succeeded; a stale name is not worth an error */
      }
    },
    async login(email: string, password: string) {
      const res = await api.post('/v1/auth/login', { body: { email, password } })
      this.adoptSession(res)
    },
    /** Signup and verification policy still apply when SSO is off. */
    loginOptions(workspaceId?: string): Promise<SsoProvidersResponse> {
      return api.get('/v1/auth/sso/providers', { query: { workspaceId } })
    },
    /** Email-first sign-in: which providers assert this address's domain. */
    discover(email: string): Promise<SsoDiscoverResponse> {
      return api.post('/v1/auth/sso/discover', { body: { email } })
    },
    /** LDAP sign-in (#75): the directory checks the password, so there is no redirect leg. */
    async ldapLogin(providerId: string, username: string, password: string) {
      const res = await api.post('/v1/auth/ldap/{providerId}/login', {
        path: { providerId },
        body: { username, password },
      })
      this.adoptSession(res)
    },
    /** Trade the callback's fragment code for a session; answers where the sign-in started. */
    async exchangeSsoCode(code: string): Promise<string> {
      const res = await api.post('/v1/auth/sso/exchange', { body: { code } })
      this.adoptSession(res)
      return res.returnTo
    },
    async signup(email: string, displayName: string, password: string) {
      const res = await api.post('/v1/auth/signup', { body: { email, displayName, password } })
      this.adoptSession(res)
    },
    async logout({ requireConfirmation = false } = {}) {
      try {
        const result = await api.post('/v1/auth/logout')
        if (requireConfirmation && result?.ok !== true) return false
      } catch (e) {
        // A lost reply can leave a live HttpOnly cookie. A 401 on retry
        // confirms the session is gone, even if the original reply was lost.
        if (requireConfirmation && !(isApiRequestError(e) && e.status === 401)) return false
      }
      this.me = null
      this.sessionUnknown = false
      this.registration = null
      // Nothing the signed-out session read may answer for the next one.
      this.queryClient.clear()
      // Nor what it left in this browser: a half-done connector setup, unpublished edits (#1101),
      // wizard drafts and try-it credentials (#1142).
      forgetSignedInStorage()
      await clearPwaCaches().catch(() => undefined)
      return true
    },
    /** The response set the session cookie; only the identity is left to take. */
    adoptSession(res: AuthSessionResponse) {
      this.adopt(res.me)
      if (res.registrationRequestId) this.registration = { id: res.registrationRequestId }
      this.loaded = true
    },
    /**
     * Persist the language choice to users.locale (docs/features/18), so it
     * follows the user to another browser. Best-effort: the cookie already
     * carries the choice for this browser, and the dev principal has no users
     * row to write to — neither is worth failing the switch over.
     */
    async saveLocale(locale: Locale) {
      if (this.me) this.me = { ...this.me, locale }
      // Built-in agent names and descriptions arrive translated by the API.
      void this.queryClient.invalidateQueries({ queryKey: ['/v1/ai/agents/choices'] })
      void this.queryClient.invalidateQueries({ queryKey: ['/v1/ai/agents'] })
      try {
        await api.patch('/v1/me', { body: { locale } })
      } catch {
        /* cookie already holds it; the durable copy can wait for the next switch */
      }
    },

    /** A provisional workspace for independent routes before the router selects one. */
    adopt(me: MeResponse) {
      this.sessionUnknown = false
      this.registration = null
      this.me = me
      const seesAll = me.mode === 'dev' || me.isAdmin
      const current = getWorkspaceId()
      if (!seesAll && !me.memberships.some((m) => m.workspaceId === current)) {
        setActiveWorkspace(me.memberships[0]?.workspaceId ?? null)
      }
    },
  },
})

/** A profile refresh may reveal a new grant. Wait for navigation to resolve
 * the workspace and run its guards before exposing workspace controls. */
export function usePersonalOnly() {
  const auth = useAuthStore()
  const route = useRoute()
  return computed(() => !!route.meta.personal && (auth.needsWorkspace || !route.meta.scope))
}

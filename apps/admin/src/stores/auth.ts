// Auth store: resolves /v1/me once per page load and drives the router guard,
// like apps/web's stores/auth.ts. The session is the member app's HttpOnly
// cookie (#650); nothing here can read it, and ordinary sign-in lives in
// the member app. The public operator link bypasses this store.
import { defineStore } from 'pinia'
import type { MeResponse } from '@knowledge/contracts'
import { fetchApi, isApiRequestError } from '@/shared/api/queries'
import { setApiLocale } from '@/shared/api/http'

export const useAuthStore = defineStore('auth', {
  state: () => ({
    me: null as MeResponse | null,
    verificationSaved: false,
    /** /v1/me answered (with a person or a 401). */
    loaded: false,
    /** /v1/me failed some other way: not a refusal, so the next navigation asks again. */
    error: null as unknown,
  }),
  getters: {
    /** AUTH_MODE=none — full access, as the API treats it. */
    isDev: (s) => s.me?.mode === 'dev',
    isAdmin: (s) => s.me?.isAdmin ?? false,
    verificationPending: (s) => s.me?.mode === 'session' && s.me.emailVerificationRequired && !s.me.emailVerified,
    /** The API's @PlatformAdmin() rule (auth/acl.guard.ts): a platform admin, or the dev principal. */
    canUseConsole(): boolean {
      return this.isDev || (this.isAdmin && !this.verificationPending)
    },
  },
  actions: {
    requireVerification(saved: boolean) {
      if (!this.me || this.me.mode !== 'session') return
      this.me = { ...this.me, emailVerified: false, emailVerificationRequired: true }
      this.verificationSaved = saved
    },
    async ensureLoaded() {
      if (this.loaded) return
      try {
        this.me = await fetchApi(this.queryClient, '/v1/me')
        setApiLocale(this.me.locale)
        this.loaded = true
        this.error = null
      } catch (e) {
        if (isApiRequestError(e) && e.status === 401) {
          this.me = null
          this.loaded = true
          this.error = null
        } else this.error = e
      }
    },
  },
})

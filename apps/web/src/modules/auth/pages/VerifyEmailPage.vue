<script setup lang="ts">
/**
 * /verify-email (docs/features/41) — two jobs on one card.
 *
 * With `?token=` it is where the mailed link lands: redeem it, then offer the
 * way on. Without one it is the waiting room for a signed-in, unconfirmed
 * account — the router sends everybody here while AUTH_REQUIRE_VERIFIED_EMAIL
 * is on, so it must work with nothing but /me, resend and sign-out.
 */
import { useI18n } from 'vue-i18n'
import { computed, onMounted, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { api, isApiRequestError } from '@/shared/api/queries'
import { registrationReturn } from '../model/personal-return'
import { useAuthStore } from '@/stores/auth'
import { Button } from '@knowledge/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@knowledge/ui/card'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const auth = useAuthStore()

const destination = computed(() => registrationReturn(router, route.query.redirect) ?? '/documents')
const token = computed(() => (typeof route.query.token === 'string' ? route.query.token : ''))
/** Only meaningful with a token; the redeem runs after hydration, never during SSR. */
const state = ref<'checking' | 'done' | 'failed' | 'retry' | 'refresh'>('checking')
const busy = ref(false)
const error = ref('')
const status = ref('')
const debugToken = ref<string | null>(null)

async function redeem() {
  const link = token.value
  state.value = 'checking'
  error.value = ''
  status.value = ''
  debugToken.value = null
  if (!link) return
  try {
    await api.post('/v1/auth/verify-email', { body: { token: link } })
    if (link !== token.value) return
    // A consumed link cannot be retried. Only the account read can.
    state.value = auth.authenticated && !auth.registration ? 'refresh' : 'done'
    if (state.value === 'refresh') await checkVerification()
  } catch (e) {
    if (link !== token.value) return
    state.value = isApiRequestError(e) && e.status === 400 ? 'failed' : 'retry'
  }
}

// A replacement link can update the query without remounting the card.
onMounted(() => {
  watch(token, redeem, { immediate: true })
})

// The emailed link often opens in another tab. Keep this tab's destination.
async function checkVerification() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  status.value = ''
  const link = token.value
  try {
    const me = await api.get('/v1/me')
    if (link !== token.value) return
    auth.adopt(me)
    if (!me.emailVerified) status.value = t('auth.verifyRequiredHint')
    else if (link) state.value = 'done'
  } catch {
    if (link === token.value) error.value = t('workspaceSetup.checkFailed')
  } finally {
    busy.value = false
  }
}

async function resend() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  status.value = ''
  try {
    const res = await api.post('/v1/auth/resend-verification')
    if (res.alreadyVerified) {
      auth.adopt(await api.get('/v1/me'))
      if (token.value) state.value = 'done'
    } else {
      status.value = t('auth.verifyResent')
      debugToken.value = res.debugToken ?? null
    }
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}

async function signOut() {
  if (busy.value) return
  busy.value = true
  status.value = ''
  if (await auth.logout({ requireConfirmation: true })) await router.replace('/login')
  else {
    error.value = t('auth.signOutFailed')
    busy.value = false
  }
}
</script>

<template>
  <div class="w-full max-w-[25rem] [overflow-wrap:anywhere]">
    <Card class="border-0 bg-transparent shadow-none sm:border sm:bg-card sm:shadow-sm">
      <CardHeader class="text-center">
        <h1 data-slot="card-title" class="leading-none font-semibold">{{ t('auth.verifyTitle') }}</h1>
        <CardDescription v-if="!token && auth.me?.emailVerificationRequired && !auth.me.emailVerified">
          {{ t('auth.verifyRequiredHint') }}
        </CardDescription>
      </CardHeader>
      <CardContent class="space-y-4 text-sm">
        <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
        <p v-if="status && !auth.me?.emailVerified" role="status">{{ status }}</p>
        <template v-if="token">
          <p v-if="state === 'checking'" class="text-muted-foreground" aria-live="polite">{{ t('auth.verifyChecking') }}</p>
          <p v-else-if="state === 'done'" aria-live="polite">{{ t('auth.verifyDone') }}</p>
          <p v-else-if="state === 'failed'" class="text-destructive" role="alert">{{ t('auth.verifyFailed') }}</p>
          <template v-else-if="state === 'retry'">
            <p role="alert" class="text-destructive">{{ t('auth.verifyRetry') }}</p>
            <Button class="w-full" :disabled="busy" @click="redeem">{{ t('common.retry') }}</Button>
          </template>
          <Button v-if="state !== 'checking' && state !== 'refresh' && (auth.registration || !auth.verificationPending)" class="w-full" as-child>
            <RouterLink v-if="auth.registration" to="/auth/registration">{{ t('auth.registration.title') }}</RouterLink>
            <RouterLink v-else :to="auth.authenticated ? destination : '/login'">
              {{ auth.authenticated ? t('auth.verifyContinue') : t('auth.backToLogin') }}
            </RouterLink>
          </Button>
          <Button v-if="state === 'failed' && auth.authenticated && !auth.me?.emailVerified" class="w-full" variant="outline" :disabled="busy" @click="resend">
            {{ busy ? t('auth.sending') : t('auth.verifyResend') }}
          </Button>
        </template>

        <template v-else-if="auth.authenticated && auth.me && !auth.me.emailVerified">
          <p>{{ t('auth.verifyPending', { email: auth.me.email }) }}</p>
          <Button class="w-full" :disabled="busy" @click="resend">
            {{ busy ? t('auth.sending') : t('auth.verifyResend') }}
          </Button>
          <Button v-if="!auth.verificationPending" class="w-full" variant="outline" as-child>
            <RouterLink :to="destination">{{ t('auth.verifyContinue') }}</RouterLink>
          </Button>
        </template>

        <template v-else-if="auth.authenticated">
          <p role="status">{{ t('auth.verifyAlready') }}</p>
          <Button class="w-full" as-child>
            <RouterLink :to="destination">{{ t('auth.verifyContinue') }}</RouterLink>
          </Button>
        </template>

        <template v-else>
          <p class="text-muted-foreground">{{ t('auth.verifyFailed') }}</p>
          <Button class="w-full" as-child>
            <RouterLink to="/login">{{ t('auth.backToLogin') }}</RouterLink>
          </Button>
        </template>
        <Button v-if="!auth.registration && (auth.verificationPending || state === 'refresh') && (!token || state !== 'checking')" class="w-full" variant="outline" :disabled="busy" @click="checkVerification">
          {{ t('workspaceSetup.check') }}
        </Button>
        <Button v-if="auth.authenticated && !auth.me?.emailVerified && (!token || state !== 'checking')" class="w-full" variant="ghost" :disabled="busy" @click="signOut">{{ t('auth.verifySignOut') }}</Button>
        <p v-if="debugToken && !auth.me?.emailVerified" class="text-xs text-muted-foreground">
          {{ t('auth.devModeToken') }}
          <RouterLink class="underline" :to="{ path: '/verify-email', query: { token: debugToken, redirect: destination } }">{{ t('auth.useItNow') }}</RouterLink>
        </p>
      </CardContent>
    </Card>
  </div>
</template>

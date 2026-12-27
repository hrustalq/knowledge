<script setup lang="ts">
/**
 * Sign in. With SSO off this is the email + password form it always was. With
 * SSO on (#75) it is email-first: the address decides whether the next step is
 * a password or the organization's identity provider. Platform-wide buttons
 * are public. Workspace buttons need a member session or a live invitation.
 *
 * The SSO probe runs in the browser only. Invitation login waits for the
 * current policy before rendering a password form, including during SSR.
 *
 * `?reauth=sso|session&workspaceId=` is how a workspace that enforces SSO
 * sends a password session here (#75 phase 4): the notice says why, and the
 * buttons show the providers for that workspace.
 *
 * An LDAP provider (#75 phase 7) has no identity provider to redirect to: its
 * button opens a username + password step in this card instead.
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { toast } from 'vue-sonner'
import { KeyRound } from 'lucide-vue-next'
import type { SsoLoginProvider } from '@knowledge/contracts'
import { personalReturn } from '../model/personal-return'
import { useAuthStore } from '@/stores/auth'
import { invitationEntry, invitationPath, invitationToken } from '../model/invitation'
import { isApiRequestError } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { ownPath, reauthKindOf, ssoErrorOf, ssoStartUrl } from '@/modules/auth/model/sso'
import { isOtherApp } from '@/shared/utils/own-path'
import { Button } from '@knowledge/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@knowledge/ui/card'
import { Input } from '@knowledge/ui/input'

const { t } = useI18n()
const auth = useAuthStore()
const route = useRoute()
const router = useRouter()

const email = ref('')
const password = ref('')
const busy = ref(false)

const redirect = computed(() => ownPath(route.query.redirect))
/** Back where the sign-in started; the admin console is another app, so a full load. */
const follow = (path: string) => (isOtherApp(path) ? window.location.assign(path) : router.push(path))
const signup = computed(() => {
  const target = personalReturn(router, route.query.redirect)
  return target ? { path: '/signup', query: { redirect: target } } : '/signup'
})
const invitation = computed(() => redirect.value === invitationPath)
// Only a successful entry check can permit password sign-in on this path.
const ssoRequired = ref<boolean>()
const invitationSso = computed(() => invitation.value && ssoRequired.value !== false)
const callbackError = computed(() => ssoErrorOf(route.query.error))
const reauth = computed(() => {
  const kind = reauthKindOf(route.query.reauth)
  if (!invitation.value) return kind
  if (ssoRequired.value) return 'sso'
  return kind === 'session' ? 'session' : null
})
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const providersFor = computed(() =>
  typeof route.query.workspaceId === 'string' && UUID.test(route.query.workspaceId) ? route.query.workspaceId : getWorkspaceId(),
)

/** null until probed, and stays null when SSO is off. */
const buttons = ref<SsoLoginProvider[] | null>(null)
const probing = ref(true)
const probeFailed = ref(false)
const signupOpen = ref(false)
const applying = ref(false)
const domainSignup = ref(false)
const domainApplying = ref(false)
/**
 * `email`: asking for the address; `password`: the address may use one; `sso`:
 * its domain belongs to a provider; `ldap`: directory credentials for `ldapProvider`.
 */
const step = ref<'email' | 'password' | 'sso' | 'ldap'>('email')
const matched = ref<SsoLoginProvider[]>([])
const passwordAllowed = ref(true)
/** The address's domain is verified and enforced: the password is gone for a reason the person can act on. */
const domainEnforced = ref(false)

function focusField(id: string) {
  void nextTick(() => document.getElementById(id)?.focus())
}

async function loadOptions() {
  probing.value = true
  probeFailed.value = false
  try {
    if (invitation.value) {
      // Recheck the credential on every visit, including callback retries.
      const token = invitationToken()
      if (!token) return
      const entry = await invitationEntry(token, auth.authenticated || !!auth.registration)
      buttons.value = entry.ssoEnabled ? entry.providers : null
      ssoRequired.value = entry.ssoRequired
    } else {
      const options = await auth.loginOptions(providersFor.value)
      buttons.value = options.enabled ? options.providers : null
      applying.value = options.registrationRequestEnabled === true
      signupOpen.value = applying.value || options.signupEnabled === true
    }
  } catch {
    probeFailed.value = true
    buttons.value = null // A password may still be allowed outside enforced SSO.
  } finally {
    probing.value = false
    if (!invitation.value || ssoRequired.value !== undefined) focusField('email')
  }
}
onMounted(loadOptions)

const emailFirst = computed(() => buttons.value !== null)
const canSignUp = computed(() => {
  if (!emailFirst.value) return signupOpen.value
  if (step.value === 'email') return signupOpen.value && !email.value
  return signupOpen.value && domainSignup.value
})
const offerApplication = computed(() => step.value === 'email' ? applying.value : domainApplying.value)
const showPassword = computed(() => !invitationSso.value && (!emailFirst.value || step.value === 'password'))

/**
 * A refused sign-in is said under the form, not only in a toast (#651): the
 * message is announced (`role="alert"`), the password field is marked invalid
 * and takes focus, so the next keystroke retypes it.
 */
const formError = ref<string | null>(null)
const passwordInvalid = ref(false)
watch(password, () => (passwordInvalid.value = false))

async function submit() {
  if (busy.value) return
  busy.value = true
  formError.value = null
  try {
    if (emailFirst.value && step.value === 'email') {
      const found = await auth.discover(email.value)
      // A verified domain can offer a provider hidden on the login page.
      // An invitation requiring SSO cannot use discovery's password fallback.
      if (invitationSso.value && (found.method !== 'sso' || !found.providers.length)) {
        formError.value = t('invitation.noMatch')
        focusField('email')
        return
      }
      // The instance mode may have changed since the initial probe.
      domainApplying.value = found.registrationRequestEnabled === true
      domainSignup.value = (domainApplying.value || found.signupEnabled === true) && found.passwordAllowed
      matched.value = found.providers
      passwordAllowed.value = found.passwordAllowed
      domainEnforced.value = found.enforced
      step.value = found.method === 'sso' ? 'sso' : 'password'
      if (step.value === 'sso') focusField('matched-provider')
      return
    }
    if (invitationSso.value) return
    try {
      await auth.login(email.value, password.value)
    } catch (e) {
      formError.value = (e as Error).message
      passwordInvalid.value = true
      focusField('password')
      return
    }
    if (auth.registration && !invitation.value) {
      const target = personalReturn(router, redirect.value)
      await router.replace({ path: '/auth/registration', query: { redirect: target } })
      return
    }
    await follow(redirect.value)
  } catch (e) {
    formError.value = (e as Error).message
    if (invitationSso.value) focusField('email')
  } finally {
    busy.value = false
  }
}

function changeEmail() {
  formError.value = null
  step.value = 'email'
  password.value = ''
  matched.value = []
  focusField('email')
}

const startUrl = (p: SsoLoginProvider) => ssoStartUrl(p.id, redirect.value, p.kind)

const ldapProvider = ref<SsoLoginProvider | null>(null)
const username = ref('')

/** A redirect provider is a link to its start route; an LDAP one opens the credentials step here. */
const providerButton = (p: SsoLoginProvider) =>
  p.kind === 'ldap' ? { as: 'button', type: 'button', onClick: () => openLdap(p) } : { as: 'a', href: startUrl(p) }

function openLdap(p: SsoLoginProvider) {
  ldapProvider.value = p
  username.value = email.value
  password.value = ''
  step.value = 'ldap'
  // The step replaces the button that was focused; keep the keyboard where the typing goes.
  focusField(username.value ? 'ldap-password' : 'ldap-username')
}

function leaveLdap() {
  password.value = ''
  step.value = matched.value.length ? 'sso' : 'email'
}

async function submitLdap() {
  if (!ldapProvider.value) return
  busy.value = true
  try {
    await auth.ldapLogin(ldapProvider.value.id, username.value, password.value)
    await follow(redirect.value)
  } catch (e) {
    // A refusal after the directory accepted the password names its reason the way a failed redirect does.
    const reason = isApiRequestError(e) ? ssoErrorOf(e.details?.loginError) : null
    toast.error(reason ? t(`auth.sso.errors.${reason}`) : (e as Error).message)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="w-full max-w-[25rem] [overflow-wrap:anywhere]">
    <!-- Below `sm` the card stops being a card: no border, no shadow, no
         surface of its own, so the form runs the full width of the phone
         instead of sitting inside a 384px box with a frame drawn around it.
         Nothing is floating above the page down there — it *is* the page. -->
    <Card class="border-0 bg-transparent shadow-none sm:border sm:bg-card sm:shadow-sm">
      <CardHeader class="text-center">
        <h1 data-slot="card-title" class="leading-none font-semibold">{{ t('auth.logIn') }}</h1>
        <CardDescription>{{ t('auth.logInSubtitle') }}</CardDescription>
      </CardHeader>
      <CardContent>
        <p
          v-if="callbackError"
          role="alert"
          class="mb-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive"
        >
          {{ t(`auth.sso.errors.${callbackError}`) }}
        </p>
        <p v-else-if="reauth" role="status" class="mb-3 rounded-md border bg-muted/40 px-3 py-2 text-sm">
          {{ t(`auth.sso.reauth.${reauth}`) }}
        </p>

        <!-- The address belongs to an identity provider. -->
        <div v-if="emailFirst && step === 'sso'" class="space-y-3">
          <p class="text-sm text-muted-foreground">{{ t('auth.sso.domainUsesSso', { email }) }}</p>
          <Button v-for="(p, index) in matched" :id="index === 0 ? 'matched-provider' : undefined" :key="p.id" v-bind="providerButton(p)" class="w-full">
            <KeyRound class="size-4" aria-hidden="true" />
            {{ t('auth.sso.continueWith', { name: p.name }) }}
          </Button>
          <div class="flex items-center justify-between text-sm text-muted-foreground">
            <button type="button" class="-mx-2 inline-flex min-h-11 items-center px-2 hover:text-foreground hover:underline" @click="changeEmail">
              {{ t('auth.sso.changeEmail') }}
            </button>
            <button
              v-if="passwordAllowed && !invitationSso"
              type="button"
              class="-mx-2 inline-flex min-h-11 items-center px-2 hover:text-foreground hover:underline"
              @click="step = 'password'"
            >
              {{ t('auth.sso.usePassword') }}
            </button>
          </div>
        </div>

        <!-- A directory provider: its own username and password, checked by the API against the directory. -->
        <form v-else-if="step === 'ldap' && ldapProvider" class="space-y-3" @submit.prevent="submitLdap">
          <div class="space-y-1">
            <h2 class="text-sm font-medium">{{ t('auth.sso.ldapTitle', { name: ldapProvider.name }) }}</h2>
            <p class="text-sm text-muted-foreground">{{ t('auth.sso.ldapHint') }}</p>
          </div>
          <div class="space-y-1">
            <label class="text-sm font-medium" for="ldap-username">{{ t('auth.sso.username') }}</label>
            <Input id="ldap-username" v-model="username" required maxlength="256" autocomplete="username" autocapitalize="none" spellcheck="false" />
          </div>
          <div class="space-y-1">
            <label class="text-sm font-medium" for="ldap-password">{{ t('auth.password') }}</label>
            <Input id="ldap-password" v-model="password" type="password" required autocomplete="current-password" />
          </div>
          <Button class="w-full" type="submit" :disabled="busy">{{ busy ? t('auth.signingIn') : t('auth.logIn') }}</Button>
          <div class="text-sm text-muted-foreground">
            <button type="button" class="-mx-2 inline-flex min-h-11 items-center px-2 hover:text-foreground hover:underline" @click="leaveLdap">
              {{ t('auth.sso.back') }}
            </button>
          </div>
        </form>

        <p v-else-if="probing" role="status">{{ t('auth.sso.checking') }}</p>
        <p v-else-if="invitationSso && !emailFirst" role="alert">{{ t('invitation.noProvider') }}</p>
        <form v-else class="space-y-3" @submit.prevent="submit">
          <div class="space-y-1">
            <label class="text-sm font-medium" for="email">{{ t('auth.email') }}</label>
            <Input
              id="email"
              v-model="email"
              type="email"
              required
              autocomplete="email"
              placeholder="you@example.com"
              :readonly="emailFirst && (busy || step === 'password')"
              :aria-describedby="invitationSso && formError ? 'login-error' : undefined"
            />
          </div>
          <template v-if="showPassword">
            <p v-if="emailFirst && !passwordAllowed" class="text-sm text-muted-foreground">{{ t(domainEnforced ? 'auth.sso.domainEnforced' : 'auth.sso.passwordDisabled') }}</p>
            <div v-else class="space-y-1">
              <label class="text-sm font-medium" for="password">{{ t('auth.password') }}</label>
              <Input
                id="password"
                v-model="password"
                type="password"
                required
                autocomplete="current-password"
                :aria-invalid="passwordInvalid || undefined"
                :aria-describedby="passwordInvalid ? 'login-error' : undefined"
              />
            </div>
          </template>
          <p v-if="formError" id="login-error" role="alert" class="text-sm text-destructive">{{ formError }}</p>
          <Button v-if="!showPassword" class="w-full" type="submit" :disabled="busy">
            {{ busy ? t('auth.sso.checking') : t('auth.sso.continue') }}
          </Button>
          <Button v-else-if="!emailFirst || passwordAllowed" class="w-full" type="submit" :disabled="busy">
            {{ busy ? t('auth.signingIn') : t('auth.logIn') }}
          </Button>
        </form>

        <!-- `min-h-11` is the touch target, and the negative inline margin
             keeps it from pushing the two links away from the form's edges. -->
        <div v-if="!probing && !invitationSso && (step === 'email' || step === 'password')" class="mt-1 flex flex-col items-center justify-between text-sm text-muted-foreground sm:flex-row">
          <button
            v-if="emailFirst && step === 'password'"
            type="button"
            class="-mx-2 inline-flex min-h-11 items-center px-2 hover:text-foreground hover:underline"
            @click="changeEmail"
          >
            {{ t('auth.sso.changeEmail') }}
          </button>
          <RouterLink v-else class="-mx-2 inline-flex min-h-11 items-center px-2 hover:text-foreground hover:underline" to="/forgot-password">{{ t('auth.forgotPassword') }}</RouterLink>
          <RouterLink
            v-if="invitation || canSignUp"
            class="-mx-2 inline-flex min-h-11 items-center px-2 hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            :to="invitation ? invitationPath : signup"
          >{{ t(invitation ? 'invitation.title' : offerApplication ? 'auth.applications.apply' : 'auth.createAccount') }}</RouterLink>
        </div>
        <div v-if="!invitation && probeFailed" class="mt-3 space-y-2 text-sm">
          <p role="alert" class="text-destructive">{{ t('auth.optionsFailed') }}</p>
          <Button variant="outline" class="w-full" :disabled="busy" @click="loadOptions">{{ t('common.retry') }}</Button>
        </div>

        <p v-else-if="!invitation && !probing && !signupOpen && step === 'email'" class="mt-2 text-sm text-muted-foreground">
          {{ t('auth.signupClosed') }}
        </p>
        <RouterLink v-if="invitationSso" to="/auth/invitation" class="inline-flex min-h-11 items-center text-sm underline">{{ t('invitation.title') }}</RouterLink>
        <div v-if="step === 'email' && buttons?.length" class="mt-4 space-y-2">
          <div class="flex items-center gap-3 text-xs text-muted-foreground">
            <span class="h-px flex-1 bg-border" />{{ t('auth.sso.or') }}<span class="h-px flex-1 bg-border" />
          </div>
          <Button v-for="p in buttons" :key="p.id" v-bind="providerButton(p)" variant="outline" class="w-full">
            <KeyRound class="size-4" aria-hidden="true" />
            {{ t('auth.sso.continueWith', { name: p.name }) }}
          </Button>
        </div>
      </CardContent>
    </Card>
  </div>
</template>

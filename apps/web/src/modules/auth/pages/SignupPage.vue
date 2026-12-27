<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { nextTick, onMounted, ref } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { api, isApiRequestError } from '@/shared/api/queries'
import { invitationEntry, invitationPath, invitationToken } from '../model/invitation'
import { personalReturn, registrationReturn } from '../model/personal-return'
import { useAuthStore } from '@/stores/auth'
import { Button } from '@knowledge/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@knowledge/ui/card'
import { Textarea } from '@knowledge/ui/textarea'
import { Input } from '@knowledge/ui/input'

const { t } = useI18n()

const auth = useAuthStore()
const router = useRouter()

const route = useRoute()
const destination = personalReturn(router, route.query.redirect)
const returnTo = registrationReturn(router, route.query.redirect)
const login = returnTo ? { path: '/login', query: { redirect: returnTo } } : '/login'
const invited = route.query.invited === '1'
const error = ref('')
const email = ref('')
const displayName = ref('')
const password = ref('')
const confirm = ref('')
const busy = ref(false)
const justification = ref('')
const applying = ref(false)
const alert = ref<HTMLElement>()

// Never draw a password form from the URL alone, including during SSR.
const step = ref<'loading' | 'failed' | 'closed' | 'email' | 'blocked' | 'form'>('loading')
const emailFirst = ref(false)
const verificationRequired = ref(false)

function focusField(id: string) {
  void nextTick(() => document.getElementById(id)?.focus())
}

async function loadOptions() {
  step.value = 'loading'
  error.value = ''
  try {
    if (invited) {
      const token = invitationToken()
      if (!token || !(await invitationEntry(token, false)).signupAllowed) {
        await router.replace(invitationPath)
        return
      }
      step.value = 'form'
    } else {
      const options = await auth.loginOptions()
      emailFirst.value = options.enabled
      verificationRequired.value = options.emailVerificationRequired
      applying.value = options.registrationRequestEnabled === true
      if (!applying.value && options.signupEnabled !== true) step.value = 'closed'
      else step.value = emailFirst.value ? 'email' : 'form'
    }
  } catch (e) {
    if (invited && isApiRequestError(e) && e.status === 410) {
      await router.replace(invitationPath)
      return
    }
    step.value = 'failed'
  }
  if (step.value === 'form') focusField('name')
  else if (step.value === 'email') focusField('email')
  else focusField('signup-recovery')
}
onMounted(loadOptions)

function changeEmail() {
  step.value = 'email'
  password.value = ''
  confirm.value = ''
  error.value = ''
  focusField('email')
}

async function checkEmail() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const found = await auth.discover(email.value)
    verificationRequired.value = found.emailVerificationRequired
    applying.value = found.registrationRequestEnabled === true
    step.value = (applying.value || found.signupEnabled === true) && found.passwordAllowed ? 'form' : 'blocked'
    focusField(step.value === 'form' ? 'name' : 'signup-recovery')
  } catch {
    error.value = t('auth.optionsFailed')
    focusField('email')
  } finally {
    busy.value = false
  }
}

async function submit() {
  if (busy.value || step.value !== 'form') return
  if (password.value !== confirm.value) {
    error.value = t('auth.passwordsDoNotMatch')
    focusField('confirm')
    return
  }
  busy.value = true
  error.value = ''
  try {
    if (invited) {
      const body = { token: invitationToken(), email: email.value, displayName: displayName.value, password: password.value }
      auth.adoptSession(await api.post('/v1/invitations/signup', { body }))
      await router.replace(invitationPath)
      return
    }
    if (applying.value) {
      const body = { email: email.value, displayName: displayName.value, password: password.value, justification: justification.value.trim() || undefined }
      auth.adoptSession(await api.post('/v1/auth/registration-requests', { body }))
      await router.replace({ path: '/auth/registration', query: { redirect: returnTo } })
      return
    }
    await auth.signup(email.value, displayName.value, password.value)
    await router.push(destination ?? '/documents')
  } catch (e) {
    if (invited && isApiRequestError(e) && [403, 409, 410].includes(e.status)) {
      if (e.details?.reason === 'wrongAccount') {
        error.value = t('invitation.wrongAccount')
        focusField('email')
      } else {
        // The invitation may have expired or the address may now need login.
        await router.replace(invitationPath)
      }
      return
    }
    if (isApiRequestError(e) && e.status === 403) {
      step.value = e.details?.reason === 'ssoRequiredForDomain' ? 'blocked' : 'closed'
      focusField('signup-recovery')
      return
    }
    error.value = (e as Error).message
    await nextTick()
    alert.value?.focus()
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="w-full max-w-[25rem] [overflow-wrap:anywhere]">
    <Card class="border-0 bg-transparent shadow-none sm:border sm:bg-card sm:shadow-sm">
      <CardHeader class="text-center">
        <h1 data-slot="card-title" class="leading-none font-semibold">{{ t(step === 'closed' || step === 'blocked' ? 'auth.signupUnavailable' : applying ? 'auth.applications.apply' : 'auth.createAccount') }}</h1>
        <CardDescription v-if="step === 'email' || step === 'form'">
          {{ t(applying ? 'auth.applications.visibility' : 'auth.signUpJoinHint') }}
          {{ verificationRequired ? t('auth.verifyRequiredHint') : '' }}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <p v-if="step === 'loading'" role="status" class="text-sm">{{ t('auth.sso.checking') }}</p>
        <div v-else-if="step === 'failed'" class="space-y-3">
          <p role="alert" class="text-sm text-destructive">{{ t('auth.optionsFailed') }}</p>
          <Button id="signup-recovery" class="min-h-11 w-full" @click="loadOptions">{{ t('common.retry') }}</Button>
        </div>
        <div v-else-if="step === 'closed' || step === 'blocked'" class="space-y-3">
          <p role="alert" class="text-sm">{{ t(step === 'closed' ? 'auth.signupClosed' : 'auth.signupBlocked') }}</p>
          <Button id="signup-recovery" as-child class="min-h-11 w-full"><RouterLink :to="login">{{ t('auth.backToLogin') }}</RouterLink></Button>
          <Button v-if="step === 'blocked'" variant="outline" class="min-h-11 w-full" @click="changeEmail">{{ t('auth.sso.changeEmail') }}</Button>
        </div>
        <form v-else-if="step === 'email'" class="space-y-3" @submit.prevent="checkEmail">
          <label class="block space-y-1 text-sm font-medium" for="email">
            {{ t('auth.email') }}
            <Input id="email" v-model="email" type="email" required autocomplete="email" :readonly="busy" />
          </label>
          <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
          <Button class="min-h-11 w-full" type="submit" :disabled="busy">{{ t(busy ? 'auth.sso.checking' : 'auth.sso.continue') }}</Button>
        </form>
        <form v-else class="space-y-3" @submit.prevent="submit">
          <div class="space-y-1">
            <label class="text-sm font-medium" for="name">{{ t('auth.displayName') }}</label>
            <Input id="name" v-model="displayName" required autocomplete="name" :placeholder="t('auth.namePlaceholder')" />
          </div>
          <div class="space-y-1">
            <label class="text-sm font-medium" for="email">{{ t('auth.email') }}</label>
            <Input id="email" v-model="email" type="email" required autocomplete="email" placeholder="you@example.com" :readonly="emailFirst" />
            <Button v-if="emailFirst" type="button" variant="link" :disabled="busy" @click="changeEmail">{{ t('auth.sso.changeEmail') }}</Button>
          </div>
          <!-- The rule rides the label row rather than sitting under the field:
               it is a condition of typing, so it has to be readable before you
               start, and it leaves the space under the input free for the thing
               that belongs there — what went wrong. -->
          <div class="space-y-1">
            <div class="flex items-baseline justify-between gap-3">
              <label class="text-sm font-medium" for="password">{{ t('auth.password') }}</label>
              <span id="password-hint" class="text-xs text-muted-foreground">{{ t('auth.atLeast8') }}</span>
            </div>
            <Input id="password" v-model="password" type="password" required minlength="8" autocomplete="new-password" aria-describedby="password-hint" />
          </div>
          <div class="space-y-1">
            <label class="text-sm font-medium" for="confirm">{{ t('auth.confirmPassword') }}</label>
            <Input id="confirm" v-model="confirm" type="password" required autocomplete="new-password" />
          </div>
          <label v-if="applying" class="block space-y-1 text-sm">
            <span>{{ t('auth.registration.justification') }}</span>
            <Textarea v-model="justification" rows="2" maxlength="2000" :disabled="busy" />
          </label>
          <p v-if="error" ref="alert" tabindex="-1" role="alert" class="text-sm text-destructive">{{ error }}</p>
          <Button class="min-h-11 w-full" type="submit" :disabled="busy">{{ busy ? t('auth.creating') : t(applying ? 'auth.applications.submit' : 'auth.signUp') }}</Button>
        </form>
        <p v-if="step !== 'closed' && step !== 'blocked'" :inert="busy" class="inert:opacity-50 mt-3 text-center text-sm text-muted-foreground">
          {{ t('auth.alreadyHaveAccount') }}
          <RouterLink class="inline-flex min-h-11 items-center underline focus-visible:ring-2 focus-visible:ring-ring" :to="invited ? invitationPath : login">{{ t('auth.logIn') }}</RouterLink>
        </p>
      </CardContent>
    </Card>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { toast } from 'vue-sonner'
import { api, isApiRequestError } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { useAuthStore } from '@/stores/auth'
import { Button } from '@knowledge/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@knowledge/ui/card'
import { Input } from '@knowledge/ui/input'
import { Textarea } from '@knowledge/ui/textarea'
import { invitationPath, invitationToken } from '../model/invitation'
import { clearRegistrationRecovery, onRegistrationFragment, takeRegistrationRecovery } from '../model/registration-recovery'

const { t } = useI18n()
const auth = useAuthStore()
const route = useRoute()
const router = useRouter()

const invite = computed(() => route.query.invite === '1')
const recovery = computed(() => !invite.value && route.query.registration === '1')
const needsSignOut = computed(() => {
  if (auth.registration) return true
  return recovery.value && (auth.sessionUnknown || (auth.authenticated && !auth.isDev))
})
const recoveryProof = ref<string>()
const alert = ref<HTMLElement>()
const token = computed(() => {
  if (recovery.value) return recoveryProof.value
  return typeof route.query.token === 'string' ? route.query.token : ''
})

const choice = ref<'apply' | 'reset'>()
const reapply = computed(() => recovery.value && choice.value === 'apply')
const email = ref('')
const name = ref('')
const justification = ref('')
const password = ref('')
const confirm = ref('')
const busy = ref(false)
const error = ref('')
const invalidLink = ref(false)
const uncertain = ref(false)

let stopListening: (() => void) | undefined
onMounted(() => {
  if (!recovery.value) return
  recoveryProof.value = takeRegistrationRecovery()
  stopListening = onRegistrationFragment((proof) => {
    recoveryProof.value = proof
    choice.value = undefined
    email.value = name.value = justification.value = password.value = confirm.value = ''
  })
})
onUnmounted(() => {
  stopListening?.()
  if (recoveryProof.value) clearRegistrationRecovery()
})

watch([choice, email], () => {
  error.value = ''
  invalidLink.value = false
  uncertain.value = false
})

const submitLabel = computed(() => {
  if (busy.value) return t('common.saving')
  if (reapply.value) return t('auth.registration.apply')
  return invite.value ? t('auth.inviteSubmit') : t('auth.resetSubmit')
})

function showFailure(e: unknown) {
  invalidLink.value = isApiRequestError(e) && e.status === 400 && e.code !== 'VALIDATION_FAILED'
  uncertain.value = isApiRequestError(e) && (!e.status || e.status >= 500)
  if (invalidLink.value) error.value = t('auth.registration.invalid')
  else if (uncertain.value) error.value = t('auth.registration.uncertain')
  else error.value = errorMessage(e, t)
}

// Separate accounts before spending a one-time link. A failed sign-out
// can then be retried without repeating either password operation.
async function signOut() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  const confirmed = await auth.logout({ requireConfirmation: true })
  busy.value = false
  if (!confirmed) error.value = t('auth.signOutFailed')
  await nextTick()
  if (!confirmed) alert.value?.focus()
  else document.querySelector<HTMLElement>('input[name="action"], #password')?.focus()
}

async function submit() {
  if (busy.value || needsSignOut.value || invalidLink.value || !token.value || (recovery.value && !choice.value)) return
  error.value = ''
  uncertain.value = false
  if (password.value !== confirm.value) {
    error.value = t('auth.passwordsDoNotMatch')
    document.getElementById('confirm')?.focus()
    return
  }
  busy.value = true
  try {
    if (reapply.value) {
      const session = await api.post('/v1/auth/registration-requests', {
        body: {
          resetToken: token.value, email: email.value.trim(), displayName: name.value.trim(),
          password: password.value, justification: justification.value.trim() || undefined,
        },
      })
      clearRegistrationRecovery()
      auth.adoptSession(session)
      await router.replace('/auth/registration')
      return
    }
    await api.post('/v1/auth/reset-password', {
      body: { token: token.value, password: password.value },
    })
    if (recovery.value) clearRegistrationRecovery()
    toast.success(invite.value ? t('auth.passwordSet') : t('auth.passwordUpdated'))
    const redirect = recovery.value && invitationToken() ? invitationPath : undefined
    await router.replace({ path: '/login', query: { redirect } })
  } catch (e) {
    showFailure(e)
    await nextTick()
    alert.value?.focus()
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="w-full max-w-[25rem]">
    <Card class="border-0 bg-transparent shadow-none sm:border sm:bg-card sm:shadow-sm">
      <CardHeader class="text-center">
        <h1 data-slot="card-title" class="leading-tight font-semibold">
          {{ invite ? t('auth.inviteTitle') : t('auth.chooseNewPassword') }}
        </h1>
        <CardDescription v-if="recovery">{{ t('auth.registration.choiceHint') }}</CardDescription>
        <CardDescription v-else>{{ invite ? t('auth.inviteSubtitle') : t('auth.resetSignsOutEverywhere') }}</CardDescription>
      </CardHeader>
      <CardContent>
        <p v-if="recovery && recoveryProof === undefined" role="status">{{ t('common.loading') }}</p>
        <p v-else-if="!token" class="text-sm text-muted-foreground" role="alert">
          <i18n-t keypath="auth.missingResetToken" tag="span" scope="global">
            <template #link>
              <RouterLink class="underline" to="/forgot-password">{{ t('auth.requestNewOne') }}</RouterLink>
            </template>
          </i18n-t>
        </p>
        <div v-else-if="needsSignOut" class="space-y-3 text-sm">
          <p>{{ t('auth.registration.signOutFirst') }}</p>
          <p v-if="error" ref="alert" role="alert" tabindex="-1" class="text-destructive focus-visible:outline-2 focus-visible:outline-offset-4">{{ error }}</p>
          <Button class="min-h-11 w-full" :disabled="busy" @click="signOut">{{ t('auth.verifySignOut') }}</Button>
        </div>
        <form v-else class="space-y-3" @submit.prevent="submit">
          <fieldset v-if="recovery" class="space-y-2 text-sm" :disabled="busy">
            <legend class="font-medium">{{ t('auth.registration.choice') }}</legend>
            <label v-for="action in ['apply', 'reset']" :key="action" class="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 focus-within:ring-2 focus-within:ring-ring">
              <input v-model="choice" type="radio" name="action" :value="action" class="mt-1 shrink-0" required />
              <span>
                <span class="block font-medium">{{ t(`auth.registration.${action}`) }}</span>
                <span class="text-muted-foreground">{{ t(`auth.registration.${action}Hint`) }}</span>
              </span>
            </label>
          </fieldset>
          <template v-if="reapply">
            <div class="space-y-1">
              <label class="text-sm font-medium" for="email">{{ t('auth.registration.email') }}</label>
              <Input id="email" v-model="email" type="email" required autocomplete="email" />
            </div>
            <div class="space-y-1">
              <label class="text-sm font-medium" for="name">{{ t('auth.displayName') }}</label>
              <Input id="name" v-model="name" required maxlength="120" pattern=".*\S.*" autocomplete="name" />
            </div>
            <div class="space-y-1">
              <label class="text-sm font-medium" for="justification">{{ t('auth.registration.justification') }}</label>
              <Textarea id="justification" v-model="justification" rows="3" maxlength="2000" />
            </div>
          </template>
          <template v-if="!recovery || choice">
            <div class="space-y-1">
              <div class="flex flex-wrap items-baseline justify-between gap-x-3">
                <label class="text-sm font-medium" for="password">{{ t('auth.newPassword') }}</label>
                <span id="password-hint" class="text-xs text-muted-foreground">{{ t('auth.atLeast8') }}</span>
              </div>
              <Input id="password" v-model="password" type="password" required minlength="8" maxlength="200" autocomplete="new-password" aria-describedby="password-hint" />
            </div>
            <div class="space-y-1">
              <label class="text-sm font-medium" for="confirm">{{ t('auth.confirmPassword') }}</label>
              <Input id="confirm" v-model="confirm" type="password" required autocomplete="new-password" />
            </div>
            <p v-if="error" ref="alert" role="alert" tabindex="-1" class="text-sm text-destructive focus-visible:outline-2 focus-visible:outline-offset-4">{{ error }}</p>
            <Button class="min-h-11 w-full" type="submit" :disabled="busy || invalidLink">{{ submitLabel }}</Button>
            <template v-if="invalidLink || uncertain">
              <Button class="h-auto min-h-11 w-full whitespace-normal" variant="outline" as-child>
                <RouterLink to="/forgot-password">{{ t('auth.registration.newLink') }}</RouterLink>
              </Button>
              <RouterLink class="block py-2 text-center text-sm underline" to="/login">{{ t('auth.backToLogin') }}</RouterLink>
            </template>
          </template>
        </form>
      </CardContent>
    </Card>
  </div>
</template>

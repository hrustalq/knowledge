<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { RouterLink, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import type { InvitationEntryResponse, InvitationReviewResponse } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@knowledge/ui/card'
import { api, isApiRequestError } from '@/shared/api/queries'
import { scopedPath } from '@/shared/route-scope'
import { useAuthStore } from '@/stores/auth'
import { clearInvitation, invitationEntry, invitationPath, takeInvitation } from '../model/invitation'
import PersonalSetupOffer from '../components/PersonalSetupOffer.vue'
import { setupOffer, type SetupOffer } from '../model/personal-setup'

const offer = ref<SetupOffer & { owner: string }>()
const auth = useAuthStore()
const router = useRouter()
const { t } = useI18n()
const heading = ref<HTMLElement>()
const signOutError = ref<HTMLElement>()
const entry = ref<InvitationEntryResponse>()
const review = ref<InvitationReviewResponse>()
const error = ref('')
const busy = ref(false)
const verificationSent = ref(false)
const hasSession = computed(() => auth.authenticated || !!auth.registration)
let token = ''

function failure(e: unknown) {
  if (!isApiRequestError(e)) return 'retry'
  const reason = e.details?.reason
  if (reason === 'registrationRequired') return reason
  if (reason === 'ssoRequired') return 'sso'
  if (reason === 'reauthRequired' || e.status === 401) return 'session'
  if (reason === 'wrongAccount' || reason === 'emailUnverified' || reason === 'membershipChanged') return reason
  if (e.status === 410 || e.status === 400) {
    clearInvitation()
    if (reason === 'revoked' || reason === 'expired') return reason
    return 'unavailable'
  }
  return 'retry'
}

function continueTo(result: InvitationReviewResponse) {
  const page = result.destination?.documentSlug
  const local = page ? '/documents/' + encodeURIComponent(page) : '/'
  const path = scopedPath(result.workspace.slug, result.destination?.projectSlug ?? null, local)
  clearInvitation()
  // A new tenant needs a fresh roster, permission cache and socket.
  window.location.replace(path + '?invited=1')
}

async function accepted(result: InvitationReviewResponse) {
  // Only an accepted grant can admit a previously restricted applicant.
  const owner = result.acceptedUserId ?? auth.me?.userId
  if (auth.registration || !auth.me?.emailVerified) await auth.reload()
  if (owner && auth.me && auth.me.userId !== owner) {
    error.value = 'wrongAccount'
    return
  }
  if (owner && auth.me?.emailVerified && !auth.registration) {
    const setup = await setupOffer()
    if (setup) offer.value = { ...setup, owner }
  }
  if (!offer.value) continueTo(result)
}

type InvitationAction = 'review' | 'accept' | 'switch' | 'continue'

async function checkRecipient(action: InvitationAction, rechecking: boolean, reviewId?: string) {
  const accept = action === 'accept'
  // A restricted /me cannot tell us whether the address is verified.
  // Let review check it unless login already told us it needs proof.
  if (!accept && auth.me && !auth.me.emailVerified && !auth.registration) await auth.reload()
  if (!accept && auth.me && !auth.me.emailVerified && !rechecking) {
    await api.post('/v1/invitations/prepare-verification', { body: { token } })
    error.value = 'emailUnverified'
    return
  }
  const result = accept
    ? await api.post('/v1/invitations/accept', { body: { token, reviewId } })
    : await api.post('/v1/invitations/review', { body: { token } })
  if (accept && result.accepted) {
    await accepted(result)
  } else if (action === 'continue' && result.accepted) {
    // Review again after the voluntary step. A removed grant must never
    // be restored, and only the server knows the page's current location.
    continueTo(result)
  } else review.value = result
}

async function handleFailure(e: unknown, rechecking: boolean) {
  error.value = failure(e)
  if (error.value === 'emailUnverified' && !auth.me && !rechecking) {
    try {
      await api.post('/v1/invitations/prepare-verification', { body: { token } })
    } catch (prepareError) {
      error.value = failure(prepareError)
    }
  }
  if (error.value === 'sso' || error.value === 'session') {
    try {
      entry.value = await invitationEntry(token, hasSession.value)
      error.value = entry.value.ssoRequired ? 'sso' : 'session'
    } catch (entryError) {
      // Identity or membership can change between the challenge and this check.
      error.value = failure(entryError)
    }
  }
}

let retryAction: InvitationAction = 'review'

async function check(action: InvitationAction = 'review') {
  if (busy.value) return
  const accept = action === 'accept'
  if (accept && (!review.value || !hasSession.value)) return
  // Retrying a destination check must never repeat acceptance or the offer.
  retryAction = action === 'continue' ? 'continue' : 'review'
  busy.value = true
  // A restricted applicant cannot refresh /me. After preparation the
  // review endpoint can check the current verification state directly.
  const rechecking = error.value === 'emailUnverified'
  // Save this confirmation only for the current acceptance.
  const reviewId = accept ? review.value?.reviewId : undefined
  offer.value = undefined
  review.value = undefined
  entry.value = undefined
  error.value = ''
  try {
    if (action === 'switch') {
      verificationSent.value = false
      const signedOut = await auth.logout({ requireConfirmation: true })
      if (!signedOut) {
        error.value = 'signOutFailed'
        return
      }
    }
    if (!token) token = takeInvitation()
    if (!token) {
      error.value = 'unavailable'
      return
    }
    if (!hasSession.value) {
      entry.value = await invitationEntry(token, auth.authenticated)
      return
    }
    await checkRecipient(action, rechecking, reviewId)
  } catch (e) {
    await handleFailure(e, rechecking)
  } finally {
    busy.value = false
    await nextTick()
    if (signOutError.value) signOutError.value.focus()
    else heading.value?.focus()
  }
}

async function resend() {
  busy.value = true
  try {
    const response = await api.post('/v1/auth/resend-verification')
    verificationSent.value = !response.alreadyVerified
  } catch {
    error.value = 'retry'
    return
  } finally {
    busy.value = false
  }
  if (!verificationSent.value) await check()
}

function signIn() {
  const query: Record<string, string> = { redirect: invitationPath }
  if (entry.value?.ssoRequired) query.reauth = 'sso'
  else if (error.value === 'session') query.reauth = 'session'
  return router.push({ path: '/login', query })
}

onMounted(() => check())
</script>

<template>
  <PersonalSetupOffer v-if="offer" :offer="offer" :owner="offer.owner" :busy="busy" @proceed="check('continue')" />
  <div v-else class="w-full max-w-md">
    <Card class="gap-5 shadow-sm">
      <CardHeader>
        <h1 ref="heading" tabindex="-1" class="text-xl font-semibold tracking-tight focus-visible:outline-2 focus-visible:outline-offset-4">
          {{ t(review?.accepted ? 'invitation.accepted' : 'invitation.title') }}
        </h1>
        <CardDescription v-if="auth.me && !busy" class="break-all">{{ auth.me.email }}</CardDescription>
      </CardHeader>
      <CardContent class="space-y-4 text-sm">
        <p v-if="busy" role="status">{{ t('invitation.checking') }}</p>
        <p v-if="error === 'signOutFailed'" ref="signOutError" role="alert" tabindex="-1" class="text-destructive focus-visible:outline-2 focus-visible:outline-offset-4">
          {{ t('auth.signOutFailed') }}
        </p>
        <p v-else-if="error" role="alert" class="text-destructive">{{ t(`invitation.${error}`) }}</p>
        <template v-if="review">
          <dl class="space-y-3 rounded-lg border bg-muted/30 p-4 [overflow-wrap:anywhere]">
            <div>
              <dt class="text-muted-foreground">{{ t('invitation.workspace') }}</dt>
              <dd class="text-base font-semibold">{{ review.workspace.name }}</dd>
            </div>
            <div>
              <dt class="text-muted-foreground">{{ t('invitation.role') }}</dt>
              <dd class="font-medium">{{ t(`role.${review.role}`) }}</dd>
            </div>
            <div v-if="review.destination">
              <dt class="text-muted-foreground">{{ t(review.destination.documentSlug ? 'invitation.page' : 'invitation.project') }}</dt>
              <dd class="font-medium">{{ review.destination.title }}</dd>
            </div>
          </dl>
          <p v-if="review.reviewId" role="status">{{ t('invitation.recovery') }}</p>
          <p v-if="review.destinationUnavailable" role="status">{{ t('invitation.fallback') }}</p>
          <Button class="min-h-11 w-full" :disabled="busy" @click="check('accept')">
            {{ t(review.accepted ? 'common.continue' : 'invitation.accept') }}
          </Button>
        </template>
        <template v-else-if="entry && (!error || error === 'sso' || error === 'session')">
          <p v-if="!error">{{ t(entry.ssoRequired ? 'invitation.sso' : 'invitation.signIn') }}</p>
          <Button class="min-h-11 w-full" :disabled="busy" @click="signIn">{{ t('auth.logIn') }}</Button>
          <Button v-if="entry.signupAllowed && !hasSession" class="min-h-11 w-full" variant="outline" as-child>
            <RouterLink to="/signup?invited=1">{{ t('auth.createAccount') }}</RouterLink>
          </Button>
        </template>
        <template v-else-if="error === 'emailUnverified'">
          <p v-if="verificationSent" role="status">{{ t('auth.verifyResent') }}</p>
          <Button v-else class="min-h-11 w-full" :disabled="busy" @click="resend">{{ t('auth.verifyResend') }}</Button>
          <Button class="min-h-11 w-full" :disabled="busy" variant="outline" @click="check()">{{ t('common.retry') }}</Button>
        </template>
        <Button v-else-if="error === 'registrationRequired'" class="min-h-11 w-full" variant="outline" as-child>
          <RouterLink to="/auth/registration">{{ t('auth.registration.title') }}</RouterLink>
        </Button>
        <Button v-else-if="error === 'retry'" class="min-h-11 w-full" :disabled="busy" @click="check(retryAction)">{{ t('common.retry') }}</Button>
        <Button v-else-if="error && !['wrongAccount', 'session', 'signOutFailed'].includes(error)" class="min-h-11 w-full" variant="outline" as-child>
          <RouterLink :to="hasSession ? '/' : '/login'">{{ t(hasSession ? 'common.continue' : 'auth.backToLogin') }}</RouterLink>
        </Button>
        <Button v-if="hasSession && (review || ['registrationRequired', 'wrongAccount', 'emailUnverified', 'session', 'sso', 'signOutFailed'].includes(error))" class="min-h-11 w-full" variant="outline" :disabled="busy" @click="check('switch')">
          {{ t('invitation.switch') }}
        </Button>
      </CardContent>
    </Card>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { isWorkspaceFeature, type PlatformRequestResponse } from '@knowledge/contracts'
import { RequestDetails } from '@knowledge/ui/request-inbox'
import { Button } from '@knowledge/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@knowledge/ui/card'
import { api, isApiRequestError } from '@/shared/api/queries'
import { formatDateTime } from '@/shared/utils/format'
import { errorMessage } from '@/shared/api/errors'
import { isWorkspaceAction } from '@/stores/permissions'
import { useAuthStore } from '@/stores/auth'
import { registrationReturn } from '../model/personal-return'

const auth = useAuthStore()
const route = useRoute()
const router = useRouter()
const { t } = useI18n()
const destination = ref('/')

async function approvedDestination() {
  const path = registrationReturn(router, route.query.redirect)
  if (!path || auth.verificationPending) return '/'
  const target = router.resolve(path)
  if (target.matched.some(record => record.path.endsWith('/notes') || record.path.endsWith('/notes/:id')) && !auth.me?.notesEnabled) return '/'
  const slug = target.params.workspaceSlug
  if (!slug) return path
  if (auth.needsWorkspace) return '/'
  const { workspaces } = await api.get('/v1/workspaces')
  const workspace = workspaces.find(w => w.slug === slug)
  if (!workspace || !auth.me?.memberships.some(m => m.workspaceId === workspace.workspaceId)) return '/'
  // The router checks again on navigation. Check here too so Continue never
  // offers an admin-only or disabled section to a newly admitted member.
  const workspaceId = workspace.workspaceId
  const needs = target.matched.map(record => record.meta.permission).filter(isWorkspaceAction)
  const features = target.matched.map(record => record.meta.feature).filter(isWorkspaceFeature)
  try {
    if (needs.length) {
      const grants = await api.get('/v1/me/permissions', { query: { workspaceId } })
      if (!needs.every(action => grants[action])) return '/'
    }
    if (features.length) {
      const policy = await api.get('/v1/workspaces/{id}/features', { path: { id: workspaceId } })
      if (features.some(key => policy.disabled.includes(key) || policy.unavailable?.includes(key))) return '/'
    }
  } catch (e) {
    if (isApiRequestError(e) && [403, 404].includes(e.status)) return '/'
    throw e
  }
  return path
}

const heading = ref<HTMLElement>()
const alert = ref<HTMLElement>()
const withdrawalId = useId()
const hasSession = computed(() => !!auth.registration || auth.authenticated)
const application = ref<PlatformRequestResponse>()
const status = computed(() => application.value?.status)
const verified = computed(() => application.value?.emailVerified ?? auth.me?.emailVerified)
const busy = ref(false)
const confirming = ref(false)
const error = ref('')
const verification = ref('')

async function read(id?: string) {
  if (!id) return api.get('/v1/platform-requests/registration')
  return api.get('/v1/platform-requests/{id}', { path: { id } })
}

async function check(withdraw = false) {
  const id = auth.registration?.id
  if (!hasSession.value || busy.value || (withdraw && !id)) return
  busy.value = true
  confirming.value = false
  error.value = ''
  try {
    const request = withdraw && id
      ? await api.post('/v1/platform-requests/{id}/withdraw', { path: { id } })
      : await read(id)
    // A valid session can resume without another login. A failed or mismatched
    // identity read must never open a destination using an old membership.
    if (request.status === 'approved') {
      const me = await api.get('/v1/me')
      if (me.userId !== request.ownerId) throw new Error('Registration owner changed')
      auth.adopt(me)
      destination.value = await approvedDestination()
    }
    application.value = request
    if (auth.registration) auth.registration.id = request.id
  } catch (e) {
    if (!auth.registration && isApiRequestError(e) && e.status === 404) {
      await router.replace('/')
      return
    }
    // A lost withdrawal reply may already have closed the request.
    application.value = undefined
    error.value = t('auth.registration.unconfirmed')
  } finally {
    busy.value = false
    await nextTick()
    if (alert.value) alert.value.focus()
    else heading.value?.focus()
  }
}

async function confirmWithdrawal(show: boolean) {
  confirming.value = show
  await nextTick()
  document.getElementById(withdrawalId)?.focus()
}

async function resend() {
  busy.value = true
  error.value = ''
  try {
    const result = await api.post('/v1/auth/resend-verification')
    verification.value = result.alreadyVerified ? t('auth.verifyAlready') : t('auth.verifyResent')
  } catch (e) {
    error.value = errorMessage(e, t)
    await nextTick()
    alert.value?.focus()
  } finally {
    busy.value = false
  }
}

async function signOut() {
  if (busy.value) return
  busy.value = true
  confirming.value = false
  error.value = ''
  if (await auth.logout({ requireConfirmation: true })) {
    await router.replace('/login')
    return
  }
  busy.value = false
  error.value = t('auth.signOutFailed')
  await nextTick()
  alert.value?.focus()
}

onMounted(() => {
  if (auth.me && auth.me.mode !== 'session') return router.replace('/')
  return check()
})
</script>

<template>
  <div class="w-full max-w-[25rem] [overflow-wrap:anywhere]">
    <Card class="border-0 bg-transparent shadow-none sm:border sm:bg-card sm:shadow-sm">
      <CardHeader>
        <h1 ref="heading" tabindex="-1" class="text-xl font-semibold focus-visible:outline-2 focus-visible:outline-offset-4">
          {{ t('auth.registration.title') }}
        </h1>
        <CardDescription v-if="auth.me" class="break-all">{{ auth.me.email }}</CardDescription>
      </CardHeader>
      <CardContent class="space-y-3 text-sm">
        <p v-if="error" ref="alert" role="alert" tabindex="-1" class="text-destructive focus-visible:outline-2 focus-visible:outline-offset-4">{{ error }}</p>
        <template v-if="!hasSession">
          <p>{{ t('auth.registration.login') }}</p>
          <Button class="min-h-11 w-full" as-child>
            <RouterLink to="/login">{{ t('auth.logIn') }}</RouterLink>
          </Button>
        </template>
        <template v-else>
          <p v-if="status" role="status">
            <span v-if="application?.notificationId" class="block font-medium text-primary">{{ t('auth.registration.notification') }}</span>
            {{ t(`auth.registration.status.${status}`) }}
          </p>
          <p v-else-if="busy" role="status">{{ t('auth.registration.checking') }}</p>
          <RequestDetails v-if="application" :request="application" :date="formatDateTime" />
          <Button v-if="status === 'approved'" class="min-h-11 w-full" as-child>
            <a :href="destination">{{ t('common.continue') }}</a>
          </Button>
          <template v-else-if="status && status !== 'pending'">
            <p>{{ t('auth.registration.closed') }}</p>
            <Button class="h-auto min-h-11 w-full whitespace-normal" as-child>
              <RouterLink to="/forgot-password">{{ t('auth.registration.newLink') }}</RouterLink>
            </Button>
          </template>
          <template v-else-if="confirming">
            <p :id="withdrawalId" role="alert" tabindex="-1" class="focus-visible:outline-2 focus-visible:outline-offset-4">{{ t('auth.registration.confirm') }}</p>
            <Button class="min-h-11 w-full" variant="destructive" @click="check(true)">{{ t('auth.registration.withdraw') }}</Button>
            <Button class="min-h-11 w-full" variant="outline" @click="confirmWithdrawal(false)">{{ t('common.cancel') }}</Button>
          </template>
          <template v-else>
            <template v-if="status === 'pending' && !verified">
              <p v-if="verification" role="status">{{ verification }}</p>
              <template v-else>
                <p>{{ t('auth.registration.verify') }}</p>
                <Button class="min-h-11 w-full" variant="outline" :disabled="busy" @click="resend">{{ t('auth.verifyResend') }}</Button>
              </template>
            </template>
            <Button class="min-h-11 w-full" :disabled="busy" @click="check()">{{ t('auth.registration.check') }}</Button>
            <Button v-if="status === 'pending'" :id="withdrawalId" class="min-h-11 w-full" variant="outline" :disabled="busy" @click="confirmWithdrawal(true)">
              {{ t('auth.registration.withdraw') }}
            </Button>
          </template>
        </template>
        <Button v-if="hasSession" class="min-h-11 w-full" variant="ghost" :disabled="busy" @click="signOut">
          {{ t('auth.verifySignOut') }}
        </Button>
      </CardContent>
    </Card>
  </div>
</template>

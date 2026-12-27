<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { RouterLink, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import type { PlatformRequestResponse } from '@knowledge/contracts'
import { RequestDetails } from '@knowledge/ui/request-inbox'
import { Button } from '@knowledge/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@knowledge/ui/card'
import { api } from '@/shared/api/queries'
import { formatDateTime } from '@/shared/utils/format'
import { errorMessage } from '@/shared/api/errors'
import { useAuthStore } from '@/stores/auth'

const auth = useAuthStore()
const router = useRouter()
const { t } = useI18n()
const heading = ref<HTMLElement>()
const alert = ref<HTMLElement>()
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
  if (!auth.registration || busy.value || (withdraw && !id)) return
  busy.value = true
  confirming.value = false
  error.value = ''
  try {
    const request = withdraw && id
      ? await api.post('/v1/platform-requests/{id}/withdraw', { path: { id } })
      : await read(id)
    application.value = request
    auth.registration = { id: request.id ?? id }
  } catch {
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

onMounted(() => check())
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
        <template v-if="!auth.registration">
          <p>{{ t('auth.registration.login') }}</p>
          <Button class="min-h-11 w-full" as-child>
            <RouterLink to="/login">{{ t('auth.logIn') }}</RouterLink>
          </Button>
        </template>
        <template v-else>
          <p v-if="status" role="status">{{ t(`auth.registration.status.${status}`) }}</p>
          <p v-else-if="busy" role="status">{{ t('auth.registration.checking') }}</p>
          <RequestDetails v-if="application" :request="application" :date="formatDateTime" />
          <Button v-if="status === 'approved'" class="min-h-11 w-full" as-child>
            <a href="/">{{ t('common.continue') }}</a>
          </Button>
          <template v-else-if="status && status !== 'pending'">
            <p>{{ t('auth.registration.closed') }}</p>
            <Button class="h-auto min-h-11 w-full whitespace-normal" as-child>
              <RouterLink to="/forgot-password">{{ t('auth.registration.newLink') }}</RouterLink>
            </Button>
          </template>
          <template v-else-if="confirming">
            <p role="alert">{{ t('auth.registration.confirm') }}</p>
            <Button class="min-h-11 w-full" variant="destructive" @click="check(true)">{{ t('auth.registration.withdraw') }}</Button>
            <Button class="min-h-11 w-full" variant="outline" @click="confirming = false">{{ t('common.cancel') }}</Button>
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
            <Button v-if="status === 'pending'" class="min-h-11 w-full" variant="outline" :disabled="busy" @click="confirming = true">
              {{ t('auth.registration.withdraw') }}
            </Button>
          </template>
        </template>
        <Button v-if="auth.registration" class="min-h-11 w-full" variant="ghost" :disabled="busy" @click="signOut">
          {{ t('auth.verifySignOut') }}
        </Button>
      </CardContent>
    </Card>
  </div>
</template>

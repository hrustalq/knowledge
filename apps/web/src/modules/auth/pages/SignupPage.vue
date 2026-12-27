<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, nextTick, onMounted, ref } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { api } from '@/shared/api/queries'
import { invitationPath, invitationToken } from '../model/invitation'
import { useAuthStore } from '@/stores/auth'
import { Button } from '@knowledge/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@knowledge/ui/card'
import { Textarea } from '@knowledge/ui/textarea'
import { Input } from '@knowledge/ui/input'

const { t } = useI18n()

const auth = useAuthStore()
const router = useRouter()

const invited = useRoute().query.invited === '1'
const error = ref('')
const email = ref('')
const displayName = ref('')
const password = ref('')
const confirm = ref('')
const busy = ref(false)
const justification = ref('')
const mode = ref<'open' | 'apply' | 'closed' | 'failed' | 'checking'>(invited ? 'open' : 'checking')
const applying = computed(() => mode.value === 'apply')
const alert = ref<HTMLElement>()

async function checkOptions() {
  if (invited) return
  mode.value = 'checking'
  try {
    const options = await api.get('/v1/auth/sso/providers')
    if (options.registrationRequestEnabled) mode.value = 'apply'
    else mode.value = options.signupEnabled ? 'open' : 'closed'
  } catch {
    mode.value = 'failed'
  }
}
onMounted(checkOptions)

async function submit() {
  if (busy.value || (!applying.value && mode.value !== 'open')) return
  if (password.value !== confirm.value) {
    error.value = t('auth.passwordsDoNotMatch')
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
      await router.replace('/auth/registration')
      return
    }
    await auth.signup(email.value, displayName.value, password.value)
    await router.push('/documents')
  } catch (e) {
    error.value = (e as Error).message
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
        <h1 data-slot="card-title" class="leading-none font-semibold">{{ t(applying ? 'auth.applications.apply' : 'auth.createAccount') }}</h1>
        <CardDescription v-if="applying">{{ t('auth.applications.visibility') }}</CardDescription>
        <CardDescription v-else-if="mode === 'open'">{{ t('auth.signUpJoinHint') }}</CardDescription>
      </CardHeader>
      <CardContent>
        <p v-if="mode === 'checking'" role="status">{{ t('common.loading') }}</p>
        <template v-else-if="mode === 'failed'">
          <p role="alert" class="text-sm text-destructive">{{ t('auth.applications.optionsFailed') }}</p>
          <Button variant="outline" @click="checkOptions">{{ t('auth.applications.retryOptions') }}</Button>
        </template>
        <p v-else-if="mode === 'closed'" role="status">{{ t('auth.applications.closure') }}</p>
        <form v-else class="space-y-3" @submit.prevent="submit">
          <div class="space-y-1">
            <label class="text-sm font-medium" for="name">{{ t('auth.displayName') }}</label>
            <Input id="name" v-model="displayName" required autocomplete="name" :placeholder="t('auth.namePlaceholder')" />
          </div>
          <div class="space-y-1">
            <label class="text-sm font-medium" for="email">{{ t('auth.email') }}</label>
            <Input id="email" v-model="email" type="email" required autocomplete="email" placeholder="you@example.com" />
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
          <Button class="w-full" type="submit" :disabled="busy">{{ busy ? t('auth.creating') : t(applying ? 'auth.applications.submit' : 'auth.signUp') }}</Button>
        </form>
        <p class="mt-3 text-center text-sm text-muted-foreground">
          {{ t('auth.alreadyHaveAccount') }}
          <RouterLink class="inline-block py-1 hover:text-foreground hover:underline" :to="invited ? invitationPath : '/login'">{{ t('auth.logIn') }}</RouterLink>
        </p>
      </CardContent>
    </Card>
  </div>
</template>

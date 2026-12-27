<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ref } from 'vue'
import { RouterLink } from 'vue-router'
import { errorMessage } from '@/shared/api/errors'
import { api } from '@/shared/api/queries'
import { Button } from '@knowledge/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@knowledge/ui/card'
import { Input } from '@knowledge/ui/input'

const { t } = useI18n()

const email = ref('')
const busy = ref(false)
const error = ref('')
const sent = ref(false)
/** Dev convenience: the API echoes the token back when NODE_ENV != production. */
const debugToken = ref<string | null>(null)

async function submit() {
  if (busy.value) return
  error.value = ''
  busy.value = true
  try {
    const res = await api.post('/v1/auth/forgot-password', {
      body: { email: email.value },
    })
    sent.value = true
    debugToken.value = res.debugToken ?? null
  } catch (e) {
    error.value = errorMessage(e, t)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="w-full max-w-[25rem]">
    <Card class="border-0 bg-transparent shadow-none sm:border sm:bg-card sm:shadow-sm">
      <CardHeader class="text-center">
        <h1 data-slot="card-title" class="leading-none font-semibold">{{ t('auth.resetTitle') }}</h1>
        <CardDescription>{{ t('auth.forgotIssueHint') }}</CardDescription>
      </CardHeader>
      <CardContent>
        <div v-if="sent" class="space-y-3 text-sm">
          <p role="status" class="break-words">
            <i18n-t keypath="auth.resetIssued" tag="span" scope="global">
              <template #email><span class="font-medium">{{ email }}</span></template>
            </i18n-t>
          </p>
          <p v-if="debugToken" class="rounded-md border bg-muted/50 p-2 break-all">
            {{ t('auth.devModeToken') }}
            <RouterLink class="underline" :to="`/reset-password?token=${debugToken}`">{{ t('auth.useItNow') }}</RouterLink>
          </p>
          <RouterLink class="inline-flex min-h-11 items-center text-muted-foreground hover:text-foreground hover:underline" to="/login">
            {{ t('auth.backToLogin') }}
          </RouterLink>
        </div>
        <form v-else class="space-y-3" @submit.prevent="submit">
          <div class="space-y-1">
            <label class="text-sm font-medium" for="email">{{ t('auth.email') }}</label>
            <Input id="email" v-model="email" type="email" required autocomplete="email" placeholder="you@example.com" />
          </div>
          <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
          <Button class="min-h-11 w-full" type="submit" :disabled="busy">{{ busy ? t('auth.sending') : t('auth.forgotSubmit') }}</Button>
          <RouterLink class="mx-auto flex min-h-11 items-center justify-center text-sm text-muted-foreground hover:text-foreground hover:underline" to="/login">
            {{ t('auth.backToLogin') }}
          </RouterLink>
        </form>
      </CardContent>
    </Card>
  </div>
</template>

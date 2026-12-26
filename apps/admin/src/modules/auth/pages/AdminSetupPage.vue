<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { ShieldCheck } from 'lucide-vue-next'
import type { AdminSetupPreview, Locale } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { Label } from '@knowledge/ui/label'
import { errorReason } from '@/shared/api/errors'
import { setApiLocale } from '@/shared/api/http'
import { api } from '@/shared/api/queries'

const { t, locale } = useI18n()
function setLanguage(lang: Locale) {
  locale.value = lang
  document.documentElement.lang = lang
  setApiLocale(lang)
}
setLanguage(navigator.language.startsWith('ru') ? 'ru' : 'en')

const route = useRoute()
const router = useRouter()
const preview = ref<AdminSetupPreview>()
const failed = ref(false)
const saving = ref(false)
const password = ref('')
const confirmed = ref(false)
const available = computed(() => {
  // Match class-validator's code point count, including text/emoji presentation selectors.
  const length = Array.from(password.value.replace(/([^\uFE0E\uFE0F])[\uFE0E\uFE0F]/gu, '$1')).length
  return confirmed.value && length >= 8 && length <= 200 && !saving.value
})

let token = ''
let requests: AbortController
let timeout: number | undefined

function discardLink() {
  requests?.abort()
  window.clearTimeout(timeout)
}
onUnmounted(discardLink)

watch(() => route.hash, (hash, previous) => {
  // Vue Router reuses this page for another link. Ignore our own fragment removal.
  if (route.name !== 'admin-setup' || (!hash && previous !== undefined)) return
  token = new URLSearchParams(hash.slice(1)).get('token') ?? ''
  void router.replace({ name: 'admin-setup' })
  discardLink()
  requests = new AbortController()
  preview.value = undefined
  password.value = ''
  confirmed.value = false
  saving.value = false
  void inspect()
}, { immediate: true })

async function inspect() {
  failed.value = false
  if (!/^ka_[0-9a-f]{64}$/.test(token)) {
    preview.value = { state: 'invalid' }
    return
  }
  const { signal } = requests
  try {
    const link = await api.post('/v1/auth/admin-setup/inspect', { body: { token }, signal })
    if (signal.aborted) return
    preview.value = link
    if (link.state === 'ready') {
      timeout = window.setTimeout(() => {
        preview.value = { state: 'expired' }
        password.value = ''
      }, Date.parse(link.expiresAt) - Date.now())
    }
  } catch {
    if (!signal.aborted) failed.value = true
  }
}

async function submit() {
  if (!available.value || preview.value?.state !== 'ready') return
  const { signal } = requests
  saving.value = true
  failed.value = false
  try {
    await api.post('/v1/auth/admin-setup/redeem', {
      body: { token, confirmedEmail: preview.value.email, password: password.value },
      signal,
    })
    if (!signal.aborted) window.location.replace('/admin/')
  } catch (error) {
    if (signal.aborted) return
    const state = errorReason(error)
    if (state === 'expired' || state === 'used' || state === 'invalid') {
      window.clearTimeout(timeout)
      preview.value = { state }
      password.value = ''
    } else failed.value = true
    saving.value = false
  }
}
</script>

<template>
  <main class="grid min-h-dvh place-items-center px-4 py-8">
    <section class="bg-card text-card-foreground w-full min-w-0 max-w-md space-y-5 rounded-xl border p-5 shadow-sm sm:p-8">
      <header class="flex items-center justify-between gap-3">
        <ShieldCheck aria-hidden="true" class="text-primary size-7" />
        <Button variant="outline" size="sm" :lang="locale === 'ru' ? 'en' : 'ru'" @click="setLanguage(locale === 'ru' ? 'en' : 'ru')">
          {{ t('admin.setup.language') }}
        </Button>
      </header>
      <h1 class="font-display text-2xl font-semibold tracking-tight">
        {{ t(preview?.state === 'ready' && preview.mode === 'recovery' ? 'admin.setup.recovery' : 'admin.setup.title') }}
      </h1>
      <p v-if="failed" role="alert" class="text-destructive text-sm">{{ t('admin.setup.failed') }}</p>
      <template v-if="!preview">
        <Button v-if="failed" variant="outline" @click="inspect">{{ t('admin.gate.retry') }}</Button>
        <p v-else role="status">{{ t('admin.setup.checking') }}</p>
      </template>
      <div v-else-if="preview.state !== 'ready'" role="alert" class="space-y-2">
        <p class="font-medium">{{ t(`admin.setup.${preview.state}`) }}</p>
        <p class="text-muted-foreground text-sm">{{ t('admin.setup.request') }}</p>
      </div>
      <form v-else class="space-y-5" @submit.prevent="submit">
        <p class="text-muted-foreground text-sm">
          {{ t(preview.mode === 'setup' ? 'admin.setup.createHint' : 'admin.setup.recoverHint') }}
        </p>
        <label class="flex items-start gap-3 rounded-lg border p-3 text-sm">
          <input v-model="confirmed" type="checkbox" required :disabled="saving" class="mt-1 size-4 shrink-0 accent-primary" />
          <span class="min-w-0">
            {{ t('admin.setup.confirm') }}
            <strong class="mt-1 block [overflow-wrap:anywhere]">{{ preview.email }}</strong>
          </span>
        </label>
        <div class="space-y-2">
          <Label for="password">{{ t('admin.setup.password') }}</Label>
          <Input
            id="password" v-model="password" type="password" autocomplete="new-password" required
            :disabled="saving" aria-describedby="password-hint"
          />
          <p id="password-hint" class="text-muted-foreground text-sm">{{ t('admin.setup.hint') }}</p>
        </div>
        <Button type="submit" class="w-full" :disabled="!available">
          {{ t(saving ? 'admin.setup.saving' : 'admin.setup.submit') }}
        </Button>
      </form>
    </section>
  </main>
</template>

<style scoped>
section :deep(:focus-visible) {
  outline: 2px solid var(--primary);
  outline-offset: 3px;
}
</style>

<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import { api, isApiRequestError } from '@/shared/api/queries'
import { useAuthStore } from '@/stores/auth'
import PersonalSetupOffer from '../components/PersonalSetupOffer.vue'
import { personalReturn } from '../model/personal-return'
import { setupOffer, type SetupOffer } from '../model/personal-setup'

const { t } = useI18n()
const auth = useAuthStore()
const router = useRouter()
const route = useRoute()
const offer = ref<SetupOffer>()
const busy = ref(false)
const failed = ref(false)
const alert = ref<HTMLElement>()
const owner = auth.me?.userId
let active = true
onUnmounted(() => { active = false })

async function proceed() {
  if (busy.value) return
  busy.value = true
  failed.value = false
  try {
    // Access can change while the questionnaire is open. Don't follow an
    // old account's bookmark under a replacement session.
    const me = await api.get('/v1/me')
    if (!active) return
    if (me.userId !== owner) return window.location.replace('/')
    auth.adopt(me)
    const target = personalReturn(router, route.query.redirect, !!me.notesEnabled)
    const failure = await router.replace(target ?? '/')
    if (failure) throw failure
  } catch (error) {
    if (!active) return
    if (isApiRequestError(error) && [401, 403].includes(error.status)) return window.location.replace('/')
    failed.value = true
    await nextTick()
    alert.value?.focus()
  } finally {
    busy.value = false
  }
}

onMounted(async () => {
  offer.value = await setupOffer()
  if (active && !offer.value) await proceed()
})
</script>

<template>
  <PersonalSetupOffer v-if="offer" :offer="offer" :owner="owner" :busy="busy" @proceed="proceed">
    <p v-if="failed" ref="alert" role="alert" tabindex="-1" class="text-destructive focus-visible:outline-2">{{ t('workspaceSetup.checkFailed') }}</p>
  </PersonalSetupOffer>
  <div v-else-if="failed" class="w-full max-w-md space-y-3">
    <p ref="alert" role="alert" tabindex="-1" class="text-destructive focus-visible:outline-2">{{ t('workspaceSetup.checkFailed') }}</p>
    <Button class="min-h-11 w-full" @click="proceed">{{ t('common.retry') }}</Button>
  </div>
  <p v-else role="status">{{ t('common.loading') }}</p>
</template>

<script setup lang="ts">
import { onMounted, provide, ref, watch, watchEffect } from 'vue'
import { RouterLink, RouterView, useRoute } from 'vue-router'
import { Library } from 'lucide-vue-next'
import { useQueryClient } from '@tanstack/vue-query'
import { Toaster } from '@knowledge/ui/sonner'
import { ConfirmDialog } from '@knowledge/ui/confirm'
import AppShell from '@/app/shell/AppShell.vue'
import { useAuthStore, usePersonalOnly } from '@/stores/auth'
import { useEventsStore } from '@/stores/events'
import { useLayoutStore } from '@/stores/layout'
import { ERROR_TEXT, RAIL_MEMORY } from '@knowledge/ui/layout'
import { useSearchUiStore } from '@/modules/documents'
import { startLive } from '@/shared/api'
import { errorMessage } from '@/shared/api/errors'
import { startPwa } from '@/shared/utils/pwa'
import { authSlideDirection } from '@/app/router'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const auth = useAuthStore()
const personalOnly = usePersonalOnly()
const events = useEventsStore()
const searchUi = useSearchUiStore()
// The page rail's remembered open state (@knowledge/ui/layout cannot import a store).
provide(RAIL_MEMORY, useLayoutStore())
// What a failed page says (nor can it import the API client).
provide(ERROR_TEXT, (error) => errorMessage(error, t))

// A workspace switch from inside the search sheet reloads the app; pick the
// query back up on the other side.
onMounted(() => searchUi.hydrateFromSession())
// The service worker, its update toast and the offline notice (#472).
onMounted(() => startPwa(t))
const route = useRoute()
const queryClient = useQueryClient()

// Feature 04: one SSE connection per session — only once authenticated
// (the events endpoint needs a ?token= ticket in AUTH_MODE=api-key). The live
// WebSocket (tracked-entity updates → query-cache patching) starts alongside.
watchEffect(() => {
  // A gated account (unconfirmed address under AUTH_REQUIRE_VERIFIED_EMAIL)
  // would only collect 403s and a refused socket.
  if (!import.meta.env.SSR && auth.authenticated && route.meta.scope && !auth.verificationPending && !auth.needsWorkspace) {
    events.connect(t)
    startLive({ queryClient })
  }
})

/**
 * Which way the signed-out card slides. Resolved in a `pre`-flush watcher so it
 * is already correct when the swap it describes begins to render.
 */
const authDir = ref<'fwd' | 'back'>('fwd')
watch(
  () => route.path,
  (to, from) => {
    authDir.value = authSlideDirection(to, from)
  },
)
</script>

<template>
  <!-- Public screens and first workspace setup: quiet centered layout, no app chrome -->
  <div
    v-if="route.meta.public || route.meta.authCard || !auth.authenticated"
    class="flex min-h-screen flex-col bg-background text-foreground"
  >
    <div class="flex items-center gap-2 px-6 py-5">
      <span class="grid size-7 place-items-center rounded-md bg-primary text-primary-foreground">
        <Library class="size-4" />
      </span>
      <span class="font-display text-base font-bold tracking-tight">Knowledge</span>
    </div>
    <!-- Both shells use pane 1, so the transition name follows the active
         shell when a person signs in. -->
    <main data-kn-pane="1" class="flex flex-1 flex-col items-center justify-center px-4 py-6 sm:py-10">
      <!-- The auth cards slide laterally between each other. `out-in` because
           the two carry different forms: overlapping them would put two sets of
           labels on top of each other at different offsets. -->
      <RouterView v-slot="{ Component }">
        <Transition :name="`kn-auth-${authDir}`" mode="out-in">
          <component :is="Component" />
        </Transition>
      </RouterView>
    </main>
    <Toaster />
  </div>

  <!-- `meta.focus` (#1225): a signed-in task that owns the whole viewport —
       its own top bar and a way out, none of the shell's chrome. -->
  <div v-else-if="route.meta.focus" data-kn-pane="1" class="flex h-dvh flex-col bg-background text-foreground">
    <RouterView />
    <Toaster />
  </div>

  <!-- The regular rail, search and tree all need a selected workspace. -->
  <main v-else-if="personalOnly" data-kn-pane="1" class="mx-auto max-w-5xl space-y-4 px-4 py-6 [overflow-wrap:anywhere]">
    <RouterLink to="/setup/workspace" class="inline-flex min-h-11 items-center text-sm text-primary underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring">
      {{ t('workspaceSetup.access') }}
    </RouterLink>
    <RouterView />
    <Toaster />
  </main>
  <AppShell v-else />
  <!-- Once, for both shells: every `confirm()` draws here. -->
  <ConfirmDialog />
</template>

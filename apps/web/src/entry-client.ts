import type { StateTree } from 'pinia'
import { hydrate, type DehydratedState } from '@tanstack/vue-query'
import { createApp } from './main'
import { captureRegistrationRecovery } from './modules/auth'
import { installNavigation } from './app/router/navigation'
import { ensureLocaleMessages } from './shared/i18n'
import { hydration } from './shared/utils/hydration'
import { followSystemTheme } from './shared/utils/theme'
import { getLocale, setActiveProject, setActiveWorkspace } from './shared/api/api'
import { useProjectsStore } from './stores/projects'
import { useWorkspacesStore } from './stores/workspaces'

declare global {
  interface Window {
    __PINIA__?: Record<string, StateTree>
    __QUERIES__?: DehydratedState
  }
}

captureRegistrationRecovery()
const { app, router, pinia, i18n, queryClient } = createApp()
// Only the language the server rendered with (`<html lang>`, via getLocale) is
// fetched, alongside the route's own chunks rather than after them.
const messagesReady = ensureLocaleMessages(i18n, getLocale())

if (window.__PINIA__) {
  pinia.state.value = window.__PINIA__
  // Adopt the same request-local scope before rebinding scoped query keys.
  const workspaces = useWorkspacesStore(pinia)
  const projects = useProjectsStore(pinia)
  if (workspaces.activeId) setActiveWorkspace(workspaces.activeId)
  if (projects.loaded) setActiveProject(projects.activeId)
  // The answers those stores were filled from (#472). Re-reading them binds the
  // stores to their keys — so a live invalidation reaches them — from the
  // cache, without a request.
  if (window.__QUERIES__) hydrate(queryClient, window.__QUERIES__)
  if (workspaces.loaded) void workspaces.fetchList().catch(() => undefined)
  if (projects.loaded) void projects.fetchList().catch(() => undefined)
}

Promise.all([router.isReady(), messagesReady]).then(() => {
  // Hydration is synchronous: the flag covers exactly the render that adopts the server's DOM.
  hydration.active = !!window.__PINIA__
  performance.mark('knowledge:hydration-start')
  app.mount('#app')
  performance.measure('knowledge:hydration', 'knowledge:hydration-start')
  hydration.active = false
  // Route prefetch and the pending-navigation state (#627): after hydration.
  installNavigation(router, pinia, queryClient)
  // #1040: on the `system` theme an open page follows the device's dark mode.
  followSystemTheme()
})

import type { RouteRecordRaw } from 'vue-router'

export const routes: RouteRecordRaw[] = [
  { path: '/access', component: () => import('./pages/AccessPage.vue') },
  { path: '/onboarding/ai', component: () => import('./pages/OnboardingAiPage.vue') },
  { path: '/config', component: () => import('./pages/ConfigPage.vue') },
]

import type { RouteRecordRaw } from 'vue-router'

export const routes: RouteRecordRaw[] = [
  { path: '/onboarding', component: () => import('./pages/QuestionnairePage.vue') },
]

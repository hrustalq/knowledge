import type { RouteRecordRaw } from 'vue-router'

export const routes: RouteRecordRaw[] = [
  {
    path: '/onboarding',
    component: () => import('./pages/OnboardingSection.vue'),
    children: [
      { path: '', component: () => import('./pages/QuestionnairePage.vue') },
      { path: 'ai', component: () => import('./pages/OnboardingAiPage.vue') },
    ],
  },
]

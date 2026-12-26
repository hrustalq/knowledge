// Served by Vite only to the intercepted Playwright document. No product route.
import { createApp } from 'vue'
import { QuestionnaireForm } from '@/entities/person'
import { createI18nFor, ensureLocaleMessages } from '@/shared/i18n'
import '@/assets/style.css'

const locale = document.documentElement.lang
const i18n = createI18nFor(locale)
await ensureLocaleMessages(i18n, locale)
const { scope, project } = document.querySelector('#form').dataset
const props = {
  context: scope ? { workspaceId: scope, projectId: project || undefined } : undefined,
  onReviewed: (id, revision) => { document.body.dataset.reviewed = [id, revision].join('/') },
  onSkipped: () => { document.body.dataset.skipped = 'true' },
}
createApp(QuestionnaireForm, props).use(i18n).mount('#form')

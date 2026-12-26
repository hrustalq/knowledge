// Served by Vite only to the intercepted Playwright document. No product route.
import { createApp, h, shallowRef } from 'vue'
import { QuestionnaireForm } from '@/entities/person'
import { createI18nFor, ensureLocaleMessages } from '@/shared/i18n'
import '@/assets/style.css'

const locale = document.documentElement.lang
const i18n = createI18nFor(locale)
await ensureLocaleMessages(i18n, locale)
const { scope, project } = document.querySelector('#form').dataset
const context = shallowRef(scope ? { workspaceId: scope, projectId: project || undefined } : undefined)
window.addEventListener('questionnaire-context', event => { context.value = event.detail ?? undefined })
const props = {
  onReviewed: (id, revision) => { document.body.dataset.reviewed = [id, revision].join('/') },
  onSkipped: () => { document.body.dataset.skipped = document.body.dataset.skipped ? 'duplicate' : 'true' },
}
createApp({ render: () => h(QuestionnaireForm, { ...props, context: context.value }) }).use(i18n).mount('#form')

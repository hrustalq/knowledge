<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { useI18n } from 'vue-i18n'
import { Check } from 'lucide-vue-next'
import type { AdminAccessPolicyResponse } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { PageLayout, PageState } from '@knowledge/ui/layout'
import { api, isApiRequestError } from '@/shared/api/queries'
import { errorReason } from '@/shared/api/errors'
import AccessPreview from './AccessPreview.vue'

const { t } = useI18n()
const router = useRouter()
const auth = useAuthStore()
const unverified = computed(() => auth.me?.mode === 'session' && auth.me.emailVerified === false)

const path = '/v1/admin/access-policy'
const sections = ['registration', 'requireVerifiedEmail', 'workspaceCreation'] as const
type Section = typeof sections[number]
type Policy = AdminAccessPolicyResponse['policy']
const choices = {
  registration: ['invitation-only', 'open'],
  requireVerifiedEmail: [true, false],
  workspaceCreation: ['admin-only', 'self-service'],
} as const
const steps = [...sections, 'review'] as const
const step = ref(0)
const current = ref<AdminAccessPolicyResponse>()
const draft = ref<Policy>()
const busy = ref(false)
const stale = ref(false)
const error = ref('')
const saved = ref('')
const notice = ref<HTMLElement>()
const panel = ref<HTMLElement>()

function requireVerification(saved: boolean) {
  stale.value = true
  auth.requireVerification(saved)
  return router.replace('/403')
}

function clearFeedback() {
  saved.value = ''
  error.value = ''
}

function label(value: string | boolean) {
  if (typeof value === 'boolean') return t(value ? 'admin.access.required' : 'admin.access.optional')
  return t(`admin.access.${value}`)
}

async function move(index: number, preventScroll = false) {
  step.value = index
  error.value = ''
  await nextTick()
  panel.value?.focus({ preventScroll })
}

// Pin the revision to the displayed values. Background refetches must never
// silently rebase an administrator's draft onto a different policy.
async function load() {
  busy.value = true
  error.value = ''
  saved.value = ''
  try {
    const snapshot = await api.get(path)
    current.value = snapshot
    draft.value = { ...snapshot.policy }
    stale.value = false
    await move(0, true)
  } catch (e) {
    if (errorReason(e) === 'emailUnverified') return requireVerification(false)
    error.value = t('admin.access.loadFailed')
    await nextTick()
    notice.value?.focus()
  } finally {
    busy.value = false
  }
}
onMounted(load)

// A section preview and its request both exclude unsaved edits in other sections.
function changes(policy: Policy, section?: Section) {
  const { registration, workspaceCreation, requireVerifiedEmail } = policy
  if (section === 'requireVerifiedEmail') return { requireVerifiedEmail }
  if (section === 'registration' && registration !== 'approval-required') return { registration }
  if (section === 'workspaceCreation' && workspaceCreation !== 'approval-required') return { workspaceCreation }
  if (!section && registration !== 'approval-required' && workspaceCreation !== 'approval-required') {
    return { registration, workspaceCreation, requireVerifiedEmail }
  }
}

// A last-login refusal may have sent the admin to verify in another tab.
// Read the session directly, bypassing the console's cached /me.
async function confirmedInAnotherTab() {
  const identity = await api.get('/v1/me').catch(() => null)
  if (!identity?.emailVerified || !identity.isAdmin || identity.userId !== auth.me?.userId) return false
  auth.me = identity
  return true
}

async function save(section?: Section) {
  if (busy.value || stale.value || !current.value || !draft.value) return
  const patch = changes(draft.value, section)
  if (!patch) return
  busy.value = true
  error.value = ''
  saved.value = ''
  try {
    current.value = await api.patch(path, { body: { revision: current.value.revision, ...patch } })
    if (current.value.policy.requireVerifiedEmail && unverified.value && !(await confirmedInAnotherTab())) {
      return requireVerification(true)
    }
    saved.value = section ? t('admin.access.sectionSaved', { section: t(`admin.access.${section}`) }) : t('admin.access.saved')
  } catch (e) {
    if (errorReason(e) === 'emailUnverified') return requireVerification(false)
    if (errorReason(e) === 'lastAdminLogin') error.value = t('admin.access.lastLogin')
    else if (isApiRequestError(e) && e.status === 409) {
      stale.value = true
      error.value = t('admin.access.stale')
    } else if (isApiRequestError(e) && [401, 403].includes(e.status)) {
      stale.value = true
      error.value = t('admin.access.denied')
    } else error.value = t('admin.access.saveFailed')
  } finally {
    busy.value = false
    await nextTick()
    notice.value?.focus()
  }
}
</script>

<template>
  <PageLayout :title="t('admin.nav.access')" :subtitle="t('admin.sections.access')">
    <div class="access max-w-3xl space-y-4">
      <div v-if="error || saved" ref="notice" tabindex="-1" class="space-y-2 text-sm">
        <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
        <p v-else role="status">{{ saved }}</p>
        <Button v-if="stale || !current" variant="outline" :disabled="busy" @click="load">
          {{ t(stale ? 'admin.access.reload' : 'admin.gate.retry') }}
        </Button>
      </div>
      <PageState v-if="!current && busy" state="loading" :rows="4" />
      <template v-if="current && draft">
        <div v-if="current.firstRun" class="space-y-3">
          <h2 class="font-display text-lg font-semibold">{{ t('admin.access.setup') }}</h2>
          <ol class="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <li
              v-for="(name, index) in steps" :key="name"
              :aria-current="step === index ? 'step' : undefined"
              class="flex items-center gap-2 border-l-2 pl-2"
              :class="step === index ? 'border-primary font-medium' : 'text-muted-foreground'"
            >
              <Check v-if="index < step" class="text-primary size-4 shrink-0" :aria-label="t('admin.access.done')" />
              <span v-else>{{ index + 1 }}</span>
              {{ t(`admin.access.${name}`) }}
            </li>
          </ol>
        </div>

        <div ref="panel" tabindex="-1" class="space-y-4" @change="clearFeedback">
          <template v-for="(section, index) in sections" :key="section">
            <section
              v-if="!current.firstRun || step === index"
              class="space-y-3 rounded-lg border p-4" :aria-labelledby="section"
            >
              <h2 :id="section" class="font-display text-base font-semibold">{{ t(`admin.access.${section}`) }}</h2>
              <p class="text-muted-foreground text-sm">{{ t('admin.access.effective', { value: label(current.policy[section]) }) }}</p>
              <fieldset :aria-labelledby="section" :disabled="busy || stale" class="flex flex-wrap gap-2">
                <label
                  v-for="value in choices[section]" :key="String(value)"
                  class="flex w-full items-center gap-2 rounded-md border px-3 py-2 text-sm sm:w-auto"
                  :class="{ 'border-primary bg-primary/5': draft[section] === value }"
                >
                  <input v-model="draft[section]" type="radio" :name="section" :value="value" class="size-4 shrink-0 accent-primary" />
                  {{ label(value) }}
                </label>
              </fieldset>
              <p v-if="section === 'requireVerifiedEmail' && unverified && draft.requireVerifiedEmail" class="text-destructive text-sm font-medium" role="alert">
                {{ t('admin.access.verifyWarning') }}
              </p>
              <p v-if="section !== 'requireVerifiedEmail'" class="text-muted-foreground text-sm">{{ t('admin.access.unavailable') }}</p>
              <AccessPreview
                v-if="current.firstRun || draft[section] !== current.policy[section]"
                :snapshot="current" :policy="current.firstRun ? draft : { ...current.policy, ...changes(draft, section) }"
                :creation-only="section === 'workspaceCreation'"
              />
              <Button
                v-if="!current.firstRun" :disabled="busy || stale || draft[section] === current.policy[section]"
                :aria-label="t('admin.access.saveSection', { section: t(`admin.access.${section}`) })" @click="save(section)"
              >
                {{ t('admin.access.save') }}
              </Button>
            </section>
          </template>
          <section v-if="!current.firstRun || step === sections.length" class="space-y-3 rounded-lg border p-4">
            <h2 class="font-display text-base font-semibold">
              {{ t(current.firstRun ? 'admin.access.review' : 'admin.access.membership') }}
            </h2>
            <dl v-if="current.firstRun" class="divide-y text-sm">
              <div v-for="field in sections" :key="field" class="py-2 sm:flex sm:justify-between sm:gap-4">
                <dt>{{ t(`admin.access.${field}`) }}</dt>
                <dd class="font-medium">{{ label(draft[field]) }}</dd>
              </div>
            </dl>
            <p v-if="current.firstRun && unverified && draft.requireVerifiedEmail" class="text-destructive text-sm font-medium" role="alert">
              {{ t('admin.access.verifyWarning') }}
            </p>
            <p class="text-muted-foreground text-sm">{{ t('admin.access.readonly') }}</p>
            <AccessPreview :snapshot="current" :policy="current.firstRun ? draft : current.policy" />
          </section>
        </div>

        <div v-if="current.firstRun" class="flex flex-wrap gap-2">
          <Button v-if="step" variant="outline" :disabled="busy || stale" @click="move(step - 1)">{{ t('admin.access.back') }}</Button>
          <Button v-if="step < sections.length" :disabled="busy || stale" @click="move(step + 1)">{{ t('admin.access.next') }}</Button>
          <Button v-else :disabled="busy || stale || !changes(draft)" @click="save()">{{ t('admin.access.confirm') }}</Button>
        </div>
      </template>
    </div>
  </PageLayout>
</template>

<style scoped>
.access :deep(:focus-visible) {
  outline: 2px solid var(--primary);
  outline-offset: 3px;
}
</style>

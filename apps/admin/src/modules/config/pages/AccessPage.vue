<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { useI18n } from 'vue-i18n'
import { Check } from 'lucide-vue-next'
import { DEFAULT_MEMBERSHIP_ROLES, type AdminAccessPolicyResponse, type ListWorkspacesResponse } from '@knowledge/contracts'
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
type Section = typeof sections[number] | 'defaultMembership'
type Policy = AdminAccessPolicyResponse['policy']
const choices = {
  registration: ['invitation-only', 'open', 'approval-required'],
  requireVerifiedEmail: [true, false],
  workspaceCreation: ['admin-only', 'self-service', 'approval-required'],
} as const
const steps = [...sections, 'defaultMembership', 'review'] as const
const step = ref(0)
const current = ref<AdminAccessPolicyResponse>()
const draft = ref<Policy>()
const busy = ref(false)
const stale = ref(false)
const error = ref('')
const saved = ref('')
const notice = ref<HTMLElement>()
const panel = ref<HTMLElement>()

const targets = ref<ListWorkspacesResponse['workspaces']>([])
const loadingTargets = ref(false)
const targetsFailed = ref(false)
const targetInput = ref<HTMLSelectElement>()
const targetNotice = ref<HTMLElement>()
const target = computed(() => targets.value.find(w => w.workspaceId === draft.value?.defaultMembership?.workspaceId))
const previewName = computed(() => {
  if (target.value) return target.value.name
  if ((targetsFailed.value || loadingTargets.value) && draft.value?.defaultMembership?.workspaceId === current.value?.policy.defaultMembership?.workspaceId) {
    return current.value?.workspaceName
  }
  return null
})
const invalidTarget = computed(() => !!draft.value?.defaultMembership && !target.value)
const enrollmentChanged = computed(() => {
  const saved = current.value?.policy.defaultMembership
  const chosen = draft.value?.defaultMembership
  return saved?.workspaceId !== chosen?.workspaceId || saved?.role !== chosen?.role
})

// A newer policy response wins over a workspace list fetched before the save.
function reconcileSavedTarget({ policy, workspaceName }: AdminAccessPolicyResponse) {
  const id = policy.defaultMembership?.workspaceId
  if (!id) return
  if (workspaceName === null) targets.value = targets.value.filter(w => w.workspaceId !== id)
  else {
    const savedTarget = targets.value.find(w => w.workspaceId === id)
    if (savedTarget) savedTarget.name = workspaceName
  }
}

let targetRead = 0
async function loadTargets(focus = false) {
  const read = ++targetRead
  const snapshot = current.value
  loadingTargets.value = true
  targetsFailed.value = false
  try {
    const { workspaces } = await api.get('/v1/workspaces')
    if (read !== targetRead) return
    targets.value = workspaces
    // Other sections preview the saved policy even during an unsaved role edit.
    const saved = current.value?.policy.defaultMembership
    if (current.value && current.value !== snapshot) reconcileSavedTarget(current.value)
    else if (current.value && saved) {
      current.value.workspaceName = targets.value.find(w => w.workspaceId === saved.workspaceId)?.name ?? null
    }
  } catch {
    if (read !== targetRead) return
    targets.value = []
    targetsFailed.value = true
  } finally {
    if (read === targetRead) loadingTargets.value = false
    if (focus && read === targetRead) {
      await nextTick()
      if (targetNotice.value) targetNotice.value.focus()
      else targetInput.value?.focus()
    }
  }
}

function selectWorkspace(event: Event) {
  const workspaceId = (event.target as HTMLSelectElement).value
  // Never carry an administrator role over to a newly selected workspace.
  if (draft.value) draft.value.defaultMembership = workspaceId ? { workspaceId, role: 'viewer' } : null
}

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
    draft.value = structuredClone(snapshot.policy)
    void loadTargets()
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
  if (!section) return policy
  return { [section]: policy[section] } as Partial<Policy>
}

// A last-login refusal may have sent the admin to verify in another tab.
// Read the session directly, bypassing the console's cached /me.
async function confirmedInAnotherTab() {
  const identity = await api.get('/v1/me').catch(() => null)
  if (!identity?.emailVerified || !identity.isAdmin || identity.userId !== auth.me?.userId) return false
  auth.me = identity
  return true
}

async function saveError(e: unknown) {
  if (errorReason(e) === 'emailUnverified') return requireVerification(false)
  if (errorReason(e) === 'lastAdminLogin') error.value = t('admin.access.lastLogin')
  else if (errorReason(e) === 'workspaceUnavailable') {
    error.value = t('admin.access.targetGone')
    if (current.value && current.value.policy.defaultMembership?.workspaceId === draft.value?.defaultMembership?.workspaceId) {
      current.value.workspaceName = null
    }
    await loadTargets()
  } else if (isApiRequestError(e) && e.status === 409) {
    stale.value = true
    error.value = t('admin.access.stale')
  } else if (isApiRequestError(e) && [401, 403].includes(e.status)) {
    stale.value = true
    error.value = t('admin.access.denied')
  } else error.value = t('admin.access.saveFailed')
}

async function save(section?: Section) {
  if (busy.value || stale.value || !current.value || !draft.value) return
  const patch = changes(draft.value, section)
  if ((!section || section === 'defaultMembership') && invalidTarget.value) return
  busy.value = true
  error.value = ''
  saved.value = ''
  try {
    current.value = await api.patch(path, { body: { revision: current.value.revision, ...patch } })
    reconcileSavedTarget(current.value)
    if (current.value.policy.requireVerifiedEmail && unverified.value && !(await confirmedInAnotherTab())) {
      return requireVerification(true)
    }
    saved.value = section ? t('admin.access.sectionSaved', { section: t(`admin.access.${section}`) }) : t('admin.access.saved')
  } catch (e) {
    await saveError(e)
  } finally {
    busy.value = false
    await nextTick()
    notice.value?.focus()
  }
}
</script>

<template>
  <PageLayout :title="t('admin.nav.access')" :subtitle="t('admin.sections.access')">
    <div class="access min-w-0 max-w-3xl space-y-4 [overflow-wrap:anywhere]">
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
          <ol class="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-5">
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
              <AccessPreview
                v-if="current.firstRun || draft[section] !== current.policy[section]"
                :snapshot="current" :policy="current.firstRun ? draft : { ...current.policy, ...changes(draft, section) }"
                :workspace-name="current.firstRun ? previewName : current.workspaceName"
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
          <section v-if="!current.firstRun || step === sections.length" class="space-y-3 rounded-lg border p-4" aria-labelledby="membership">
            <h2 id="membership" class="font-display text-base font-semibold">{{ t('admin.access.defaultMembership') }}</h2>
            <p class="text-muted-foreground text-sm">
              {{ t('admin.access.effective', { value: current.policy.defaultMembership
                ? t('admin.access.grant', { workspace: current.workspaceName ?? current.policy.defaultMembership.workspaceId, role: label(current.policy.defaultMembership.role) })
                : t('admin.access.disabled') }) }}
            </p>
            <fieldset :disabled="busy || stale || loadingTargets" class="min-w-0 space-y-3 text-sm">
              <label class="block space-y-1">
                <span>{{ t('admin.access.workspace') }}</span>
                <select
                  ref="targetInput" :value="draft.defaultMembership?.workspaceId ?? ''"
                  class="bg-background min-h-11 w-full rounded-md border px-2"
                  :disabled="!targets.length && !draft.defaultMembership" @change="selectWorkspace"
                >
                  <option value="">{{ t('admin.access.disabled') }}</option>
                  <option v-if="invalidTarget && draft.defaultMembership" disabled :value="draft.defaultMembership.workspaceId">
                    {{ draft.defaultMembership.workspaceId }}
                  </option>
                  <option v-for="w in targets" :key="w.workspaceId" :value="w.workspaceId">{{ w.name }} (/{{ w.slug }})</option>
                </select>
              </label>
              <p v-if="loadingTargets" role="status">{{ t('admin.access.loadingTargets') }}</p>
              <p v-else-if="targetsFailed" ref="targetNotice" tabindex="-1" role="alert" class="text-destructive">{{ t('admin.access.targetsFailed') }}</p>
              <p v-else-if="!targets.length" ref="targetNotice" tabindex="-1">{{ t('admin.access.noTargets') }}</p>
              <Button v-if="!loadingTargets && (targetsFailed || !targets.length || invalidTarget)" variant="outline" @click="loadTargets(true)">
                {{ t('admin.access.refreshTargets') }}
              </Button>
              <label v-if="draft.defaultMembership" class="block space-y-1">
                <span>{{ t('admin.access.role') }}</span>
                <select v-model="draft.defaultMembership.role" :disabled="invalidTarget" class="bg-background min-h-11 w-full rounded-md border px-2">
                  <option v-for="role in DEFAULT_MEMBERSHIP_ROLES" :key="role" :value="role">{{ label(role) }}</option>
                </select>
              </label>
            </fieldset>
            <AccessPreview
              :snapshot="current" :workspace-name="previewName"
              :policy="current.firstRun ? draft : { ...current.policy, defaultMembership: draft.defaultMembership }"
            />
            <Button
              v-if="!current.firstRun" :disabled="busy || stale || !enrollmentChanged || invalidTarget"
              :aria-label="t('admin.access.saveSection', { section: t('admin.access.defaultMembership') })" @click="save('defaultMembership')"
            >
              {{ t('admin.access.save') }}
            </Button>
          </section>
          <section v-if="current.firstRun && step === steps.length - 1" class="space-y-3 rounded-lg border p-4">
            <h2 class="font-display text-base font-semibold">{{ t('admin.access.review') }}</h2>
            <dl class="divide-y text-sm">
              <div v-for="field in sections" :key="field" class="py-2 sm:flex sm:justify-between sm:gap-4">
                <dt>{{ t(`admin.access.${field}`) }}</dt>
                <dd class="font-medium">{{ label(draft[field]) }}</dd>
              </div>
            </dl>
            <p v-if="current.firstRun && unverified && draft.requireVerifiedEmail" class="text-destructive text-sm font-medium" role="alert">
              {{ t('admin.access.verifyWarning') }}
            </p>
            <AccessPreview :snapshot="current" :workspace-name="previewName" :policy="draft" />
          </section>
        </div>

        <div v-if="current.firstRun" class="flex flex-wrap gap-2">
          <Button v-if="step" variant="outline" :disabled="busy || stale" @click="move(step - 1)">{{ t('admin.access.back') }}</Button>
          <Button v-if="step < steps.length - 1" :disabled="busy || stale || (step === sections.length && invalidTarget)" @click="move(step + 1)">{{ t('admin.access.next') }}</Button>
          <Button v-else :disabled="busy || stale || invalidTarget" @click="save()">{{ t('admin.access.confirm') }}</Button>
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

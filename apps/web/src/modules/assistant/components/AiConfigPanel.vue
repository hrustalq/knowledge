<script setup lang="ts">
// Each tab edits the same draft. Providers and routes save independently.
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import { errorMessage } from '@/shared/api/errors'
import { useI18n } from 'vue-i18n'
import { formatDateTime } from '@/shared/utils/format'
import { computed, ref, useTemplateRef, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import { confirm } from '@knowledge/ui/confirm'
import { useQuery } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import type { AiSettingsResponse } from '@knowledge/contracts'
import { apiQueryOptions, useApiMutation } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { Button } from '@knowledge/ui/button'
import { Checkbox } from '@knowledge/ui/checkbox'
import { Input } from '@knowledge/ui/input'
import { Skeleton } from '@knowledge/ui/skeleton'
import AiSettingsSection from './AiSettingsSection.vue'
import AiProvidersSection from './AiProvidersSection.vue'

const { t } = useI18n()

const props = defineProps<{ canManage: boolean }>()
const tabs = ['providers', 'behavior', 'extraction', 'qualityAudit', 'budgets'] as const
const tab = ref<string>('providers')

const workspaceId = getWorkspaceId()
const query = useQuery(apiQueryOptions('/v1/ai/settings', { query: { workspaceId } }))
const settings = computed(() => query.data.value as AiSettingsResponse | undefined)

type Form = ReturnType<typeof formFrom>
const form = ref<Form | null>(null)
const loaded = ref<Form | null>(null)

function formFrom(s: AiSettingsResponse) {
  return {
    temperature: s.temperature,
    maxToolCalls: s.maxToolCalls,
    timeoutMs: s.timeoutMs,
    // Left empty unless the workspace actually overrides it, so the placeholder
    // can show what is being inherited and emptying the box means "inherit".
    extractionMinConfidence:
      s.sources.extractionMinConfidence === 'db' ? s.extractionMinConfidence : '',
    extractionMaxChunks: s.sources.extractionMaxChunks === 'db' ? s.extractionMaxChunks : '',
    qualityAuditDays: s.qualityAudit.source === 'db' ? s.qualityAudit.days : '',
    agentModeEnabled: s.agentModeEnabled,
    externalAiActions: s.externalAiActions.requested ?? s.externalAiActions.ceiling,
    workspaceMonthlyTokenBudget: s.workspaceMonthlyTokenBudget ?? '',
    defaultUserMonthlyTokenBudget: s.defaultUserMonthlyTokenBudget ?? '',
    enforceBudget: s.enforceBudget,
  }
}

/**
 * A provider or a route saved on this page refetches these settings while the
 * form below may hold unsaved edits, so a refetch moves only the fields nobody
 * has touched. Replacing the whole form threw those edits away.
 */
function rebased(next: Form, current: Form, base: Form): Form {
  const out: Record<string, unknown> = { ...next }
  for (const key of Object.keys(next) as (keyof Form)[]) {
    if (current[key] !== base[key]) out[key] = current[key]
  }
  return out as Form
}

watch(
  settings,
  (s) => {
    if (!s) return
    const next = formFrom(s)
    form.value = form.value && loaded.value ? rebased(next, form.value, loaded.value) : { ...next }
    loaded.value = next
  },
  { immediate: true },
)

// PATCH only edited fields. Sending an effective value would pin an inherited
// setting, and sending null for an untouched override would remove it.
const changes = computed(() => {
  const draft = form.value
  const base = loaded.value
  if (!draft || !base) return {}
  return Object.fromEntries(
    (Object.keys(draft) as (keyof Form)[])
      .filter(key => draft[key] !== base[key])
      .map(key => [key, draft[key] === '' ? null : draft[key]]),
  )
})
const dirty = computed(() => Object.keys(changes.value).length > 0)

const providers = useTemplateRef('providers')
const unsaved = computed(() => dirty.value || providers.value?.dirty)
function confirmLeave() {
  if (!unsaved.value) return true
  return confirm({
    title: t('ai.unsavedChanges'),
    description: t('ai.discardSettings'),
    action: t('common.discard'),
    destructive: true,
  })
}
onBeforeRouteLeave(confirmLeave)
// Sibling AI sections reuse the same :section route record.
onBeforeRouteUpdate((to, from) => to.params.section === from.params.section || confirmLeave())

function beforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault()
  event.returnValue = ''
}
watch(unsaved, (active, _, onCleanup) => {
  if (!active || import.meta.env.SSR) return
  window.addEventListener('beforeunload', beforeUnload)
  onCleanup(() => window.removeEventListener('beforeunload', beforeUnload))
})

const save = useApiMutation('patch', '/v1/ai/settings', { invalidates: () => [['/v1/ai/settings'], ['/v1/ai/agents/choices']] })

async function onSave(event: SubmitEvent) {
  if (!props.canManage || !dirty.value || save.isPending.value || !form.value) return
  // Native validation cannot focus an invalid input on a hidden tab.
  const invalid = (event.currentTarget as HTMLFormElement).querySelector<HTMLInputElement>('input:invalid')
  if (invalid) {
    tab.value = invalid.closest<HTMLElement>('[data-tab]')!.dataset.tab!
    requestAnimationFrame(() => {
      invalid.focus()
      invalid.reportValidity()
    })
    return
  }

  const submitted = { ...form.value }
  try {
    const saved = await save.mutateAsync({ body: { workspaceId, ...changes.value } })
    const next = formFrom(saved as AiSettingsResponse)
    form.value = rebased(next, form.value, submitted)
    loaded.value = next
    toast.success(t('ai.settingsSaved'))
  } catch (e) {
    toast.error(errorMessage(e, t))
  }
}

/**
 * Inheritance is the resting state, so it is the overrides that get marked.
 * Badging all seven fields "from env" on a fresh workspace put a bordered pill
 * beside every label and said nothing, since that is simply what a workspace
 * that has never been configured looks like.
 */
function overridden(field: keyof AiSettingsResponse['sources']): boolean {
  return settings.value?.sources[field] === 'db'
}

/** AI_EXTERNAL_ACTIONS_ENABLED — false takes "Open in…" away from every workspace. */
const externalCeiling = computed(() => settings.value?.externalAiActions.ceiling ?? true)
</script>

<template>
  <!-- Fills the column like the sibling tabs. It used to cap at 56rem, which
       left the form a narrow strip beside empty page on any wide screen; the
       width now goes to the controls, whose field groups gain columns as it
       grows (AiSettingsSection) instead of stretching one input across it. -->
  <div v-if="query.isPending.value" class="space-y-6">
    <div v-for="i in 3" :key="i" class="space-y-4 border-b py-6">
      <Skeleton class="h-4 w-32" />
      <div class="space-y-4">
        <Skeleton class="h-9 w-full" />
        <Skeleton class="h-9 w-full" />
      </div>
    </div>
  </div>

  <p v-else-if="!form" role="alert" class="text-destructive text-sm">{{ errorMessage(query.error.value, t) }}</p>
  <TabsRoot v-else v-model="tab" :unmount-on-hide="false">
    <TabsList :aria-label="t('ai.tabConfig')" class="mb-5 flex flex-wrap gap-x-4 gap-y-1 border-b">
      <TabsTrigger
        v-for="key in tabs"
        :key="key"
        :value="key"
        class="text-muted-foreground hover:text-foreground data-[state=active]:text-foreground data-[state=active]:border-primary focus-visible:ring-ring border-b-2 border-transparent py-2 text-sm font-medium focus-visible:ring-2"
      >
        {{ t(`ai.${key}`) }}
      </TabsTrigger>
    </TabsList>
    <TabsContent value="providers">
      <AiProvidersSection v-if="settings" ref="providers" :can-manage="canManage" :settings="settings" />
    </TabsContent>

    <form novalidate @submit.prevent="onSave">
      <TabsContent value="behavior" data-tab="behavior">
        <AiSettingsSection
          :title="t('ai.behavior')"
          :description="t('ai.behaviorDesc')"
        >
          <div class="grid gap-4 sm:grid-cols-3 xl:grid-cols-4">
            <label class="block space-y-1.5">
              <span class="text-muted-foreground text-xs font-medium">{{ t('ai.temperature') }}</span>
              <Input v-model.number="form.temperature" type="number" min="0" max="2" step="any" :disabled="!canManage" />
            </label>
            <label class="block space-y-1.5">
              <span class="text-muted-foreground text-xs font-medium">{{ t('ai.toolBudget') }}</span>
              <Input v-model.number="form.maxToolCalls" type="number" min="0" max="64" :disabled="!canManage" />
            </label>
            <label class="block space-y-1.5">
              <span class="text-muted-foreground text-xs font-medium">{{ t('ai.timeoutMs') }}</span>
              <Input v-model.number="form.timeoutMs" type="number" min="1000" max="600000" :disabled="!canManage" />
            </label>
          </div>
          <p class="text-muted-foreground text-xs leading-snug">{{ t('ai.behaviorAgentNote') }}</p>
          <label class="flex items-start gap-2.5">
            <Checkbox
              class="mt-0.5"
              :model-value="form.agentModeEnabled"
              :disabled="!canManage"
              @update:model-value="form.agentModeEnabled = $event === true"
            />
            <span class="text-sm leading-snug">
              {{ t('ai.allowAgentMode') }}
              <span class="text-muted-foreground mt-0.5 block text-xs">
                {{ t('ai.agentModeDesc') }}
              </span>
            </span>
          </label>
          <label class="flex items-start gap-2.5">
            <!-- The env ceiling can only take the actions away, so under a false
                 ceiling the box is disabled and the note below says why rather than
                 showing a setting that does nothing. -->
            <Checkbox
              class="mt-0.5"
              :model-value="form.externalAiActions && externalCeiling"
              :disabled="!canManage || !externalCeiling"
              @update:model-value="form.externalAiActions = $event === true"
            />
            <span class="text-sm leading-snug">
              {{ t('aiSettings.externalActions.label') }}
              <span v-if="overridden('externalAiActions')" class="text-primary ml-1.5 text-xs">
                {{ t('ai.overridden') }}
              </span>
              <span class="text-muted-foreground mt-0.5 block text-xs">
                {{ t('aiSettings.externalActions.hint') }}
              </span>
              <span v-if="!externalCeiling" class="text-muted-foreground mt-0.5 block text-xs">
                {{ t('aiSettings.externalActions.clampedByEnv') }}
              </span>
            </span>
          </label>
        </AiSettingsSection>
      </TabsContent>

      <TabsContent value="extraction" data-tab="extraction">
        <AiSettingsSection
          :title="t('ai.extraction')"
          :description="t('ai.extractionDesc')"
        >
          <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <label class="block space-y-1.5">
              <span class="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
                {{ t('ai.extractionMinConfidence') }}
                <span v-if="overridden('extractionMinConfidence')" class="text-primary">
                  {{ t('ai.overridden') }}
                </span>
              </span>
              <Input
                v-model.number="form.extractionMinConfidence" type="number" min="0" max="1" step="any"
                :disabled="!canManage"
                :placeholder="settings?.extractionMinConfidence?.toString()"
              />
            </label>
            <label class="block space-y-1.5">
              <span class="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
                {{ t('ai.extractionMaxChunks') }}
                <span v-if="overridden('extractionMaxChunks')" class="text-primary">
                  {{ t('ai.overridden') }}
                </span>
              </span>
              <Input
                v-model.number="form.extractionMaxChunks" type="number" min="1" max="200"
                :disabled="!canManage"
                :placeholder="settings?.extractionMaxChunks?.toString()"
              />
            </label>
          </div>
          <p class="text-muted-foreground text-xs leading-snug">{{ t('ai.extractionHint') }}</p>
        </AiSettingsSection>
      </TabsContent>

      <TabsContent value="qualityAudit" data-tab="qualityAudit">
        <AiSettingsSection :title="t('ai.qualityAudit')" :description="t('ai.qualityAuditDesc')">
          <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <label class="block space-y-1.5">
              <span class="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
                {{ t('ai.qualityAuditDays') }}
                <span v-if="settings?.qualityAudit.source === 'db'" class="text-primary">{{ t('ai.overridden') }}</span>
              </span>
              <Input
                v-model.number="form.qualityAuditDays" type="number" min="1" max="365"
                inputmode="numeric"
                :disabled="!canManage"
                :placeholder="settings?.qualityAudit.defaultDays.toString()"
              />
            </label>
          </div>
          <p v-if="settings" class="text-muted-foreground text-xs leading-snug">
            {{ t('ai.qualityAuditHint', { days: settings.qualityAudit.days, defaultDays: settings.qualityAudit.defaultDays }) }}
          </p>
        </AiSettingsSection>
      </TabsContent>

      <TabsContent value="budgets" data-tab="budgets">
        <AiSettingsSection
          :title="t('ai.budgets')"
          :description="t('ai.budgetsDesc')"
        >
          <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <label class="block space-y-1.5">
              <span class="text-muted-foreground text-xs font-medium">{{ t('ai.workspaceTokensPerMonth') }}</span>
              <Input v-model.number="form.workspaceMonthlyTokenBudget" type="number" min="0" :disabled="!canManage" :placeholder="t('ai.unlimited')" />
            </label>
            <label class="block space-y-1.5">
              <span class="text-muted-foreground text-xs font-medium">{{ t('ai.defaultPerUser') }}</span>
              <Input v-model.number="form.defaultUserMonthlyTokenBudget" type="number" min="0" :disabled="!canManage" :placeholder="t('ai.unlimited')" />
            </label>
          </div>
          <label class="flex items-start gap-2.5">
            <Checkbox
              class="mt-0.5"
              :model-value="form.enforceBudget"
              :disabled="!canManage"
              @update:model-value="form.enforceBudget = $event === true"
            />
            <span class="text-sm leading-snug">
              {{ t('ai.enforceBudget') }}
              <span class="text-muted-foreground mt-0.5 block text-xs">
                {{ t('ai.enforceBudgetDesc') }}
              </span>
            </span>
          </label>
        </AiSettingsSection>
      </TabsContent>

      <div
        v-if="tab !== 'providers' || dirty"
        class="bg-background/85 sticky bottom-0 -mx-4 -mb-6 mt-2 flex flex-wrap items-center gap-3 border-t px-4 py-3 backdrop-blur lg:-mx-8 lg:px-8"
      >
        <Button type="submit" size="sm" :disabled="!canManage || !dirty || save.isPending.value">
          {{ save.isPending.value ? t('common.saving') : t('ai.saveChanges') }}
        </Button>

        <p v-if="dirty" class="text-muted-foreground text-xs">{{ t('ai.unsavedChanges') }}</p>
        <p v-else-if="settings?.updatedAt" class="text-muted-foreground text-xs">
          {{ t('ai.savedAt', { when: formatDateTime(settings.updatedAt) }) }}
        </p>
      </div>
    </form>
  </TabsRoot>
</template>

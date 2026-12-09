<script setup lang="ts">
/**
 * Bind a namespace to a project as a repository scope (#1690, docs/features/91
 * § A repository scope is not a connector).
 *
 * The form never guesses what a group holds: **Preview** asks the server what
 * the current filters match, and **Create** stays disabled until a preview
 * answered for exactly these fields — the key in `repository-scope.ts` is that
 * fingerprint. In edit mode the same form saves the filters and the schedule,
 * and needs a preview only once the membership changed, because a schedule
 * alone cannot add or drop a repository.
 *
 * The request is built field by field, and `recursive` is sent only for a
 * GitLab connection: a GitHub org is flat by construction and the server's
 * default is the right one there (decision 5). Children's `settings` are left
 * out on purpose — the server's defaults are what a scope created here gets
 * (decision 4).
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQueryClient } from '@tanstack/vue-query'
import { ArrowLeft, Loader2 } from 'lucide-vue-next'
import type {
  ConnectionNamespace,
  ConnectionSummary,
  ConnectorScopeKind,
  ConnectorScopePreviewResponse,
  ConnectorScopeSummary,
  CreateConnectorScopeRequest,
  PreviewConnectorScopeRequest,
  UpdateConnectorScopeRequest,
} from '@knowledge/contracts'
import { api } from '@/shared/api/client'
import { errorMessage } from '@/shared/api/errors'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { Checkbox } from '@knowledge/ui/checkbox'
import { Input } from '@knowledge/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import { Textarea } from '@knowledge/ui/textarea'
import { useProjectsStore } from '@/stores/projects'
import {
  canCreateScope,
  parseGlobs,
  previewNames,
  scopeMembershipKey,
  scopeMembershipOf,
  scopeTypeOf,
  type ScopeMembership,
} from '../model/repository-scope'

const props = defineProps<{
  connection: ConnectionSummary
  /** The link step's kind for a create; the stored kind in edit mode. */
  kind: ConnectorScopeKind
  node: ConnectionNamespace
  /** Started from a project's page: the scope lands there unless changed. */
  projectId?: string
  /** Edit mode: the scope being changed. Its namespace and project never move. */
  scope?: ConnectorScopeSummary
}>()
const emit = defineEmits<{ created: [ConnectorScopeSummary]; saved: [ConnectorScopeSummary]; cancel: [] }>()

const { t } = useI18n()
const queryClient = useQueryClient()
const projects = useProjectsStore()
if (!projects.loaded) void projects.fetchList()

const editing = computed(() => props.scope !== undefined)
const kind = computed<ConnectorScopeKind>(() => props.scope?.kind ?? props.kind)
const isGitlab = computed(() => props.connection.provider === 'gitlab')

// --- fields ---

const projectId = ref(props.scope?.projectId ?? props.projectId ?? '')
const includeText = ref(props.scope?.include.join('\n') ?? '')
const excludeText = ref(props.scope?.exclude.join('\n') ?? '')
// A GitLab group's subgroups are what makes a scope "the whole group"; GitHub is flat.
const recursive = ref(props.scope?.recursive ?? true)
const includeArchived = ref(props.scope?.includeArchived ?? false)
const includeForks = ref(props.scope?.includeForks ?? true)
/** Empty is manual only — the one value the API spells as null. A number input hands back a number. */
const intervalText = ref<string | number>(
  props.scope?.syncIntervalMinutes === null || props.scope?.syncIntervalMinutes === undefined ? '' : String(props.scope.syncIntervalMinutes),
)
const intervalRaw = computed(() => (typeof intervalText.value === 'number' ? String(intervalText.value) : intervalText.value.trim()))

const membership = computed<ScopeMembership>(() => ({
  kind: kind.value,
  scopeType: scopeTypeOf(props.node),
  externalId: props.node.id,
  recursive: recursive.value,
  include: parseGlobs(includeText.value),
  exclude: parseGlobs(excludeText.value),
  includeArchived: includeArchived.value,
  includeForks: includeForks.value,
}))
const membershipKey = computed(() => scopeMembershipKey(membership.value))
/** What the scope was read with: a schedule-only edit does not need a preview. */
const baseKey = computed(() => (props.scope ? scopeMembershipKey(scopeMembershipOf(props.scope)) : null))

const intervalMinutes = computed<number | null>(() => {
  const text = intervalRaw.value
  if (text === '') return null
  const minutes = Number(text)
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10080) return null
  return minutes
})
const intervalInvalid = computed(() => intervalRaw.value !== '' && intervalMinutes.value === null)

const projectName = computed(() => projects.items.find((p) => p.projectId === projectId.value)?.name ?? projectId.value)

// --- preview: the only proof a namespace holds what the person expects ---

const preview = ref<ConnectorScopePreviewResponse | null>(null)
/** The key the last preview answered for; Create compares the form against it. */
const previewedKey = ref<string | null>(null)
const previewing = ref(false)
const previewError = ref<string | null>(null)
const shown = computed(() => (preview.value ? previewNames(preview.value) : null))

async function runPreview() {
  if (previewing.value) return
  // Snapshot before the request: the answer describes *this* membership, and a field
  // edited while the request is in flight must not inherit the answer's key.
  const snapshot = membership.value
  const key = scopeMembershipKey(snapshot)
  previewing.value = true
  previewError.value = null
  try {
    const body: PreviewConnectorScopeRequest = {
      kind: snapshot.kind,
      scopeType: snapshot.scopeType,
      externalId: snapshot.externalId,
      include: snapshot.include,
      exclude: snapshot.exclude,
      includeArchived: snapshot.includeArchived,
      includeForks: snapshot.includeForks,
    }
    if (isGitlab.value) body.recursive = snapshot.recursive
    const res = await api.post('/v1/connections/{id}/scopes/preview', { path: { id: props.connection.id }, body })
    preview.value = res
    previewedKey.value = key
  } catch (e) {
    // A preview that never answered cannot gate anything: drop the last answer too.
    preview.value = null
    previewedKey.value = null
    previewError.value = errorMessage(e, t)
  } finally {
    previewing.value = false
  }
}

/**
 * What an assistive technology hears once a preview answers. The visible block only
 * exists while there is an answer, so a live region inside it would mount already
 * populated and announce nothing — this one is always in the DOM.
 *
 * Only the successful count belongs here: a refusal is rendered with `role="alert"`,
 * which announces itself, and reading it here too would say it twice.
 */
const announcement = computed(() => {
  if (!preview.value || previewError.value) return ''
  return t('connectors.scopes.previewAnnouncement', { matched: preview.value.matched, total: preview.value.total })
})

// --- create / save ---

const canSubmit = computed(
  () =>
    !intervalInvalid.value &&
    canCreateScope({
      projectId: projectId.value,
      currentKey: membershipKey.value,
      previewedKey: previewedKey.value,
      baseKey: baseKey.value,
      preview: preview.value,
    }),
)
const saving = ref(false)
const submitError = ref<string | null>(null)
/** One label, so the template never nests a conditional to say what the button does. */
const submitLabel = computed(() => {
  if (saving.value) return editing.value ? t('common.saving') : t('connectors.scopes.creating')
  return editing.value ? t('common.save') : t('connectors.scopes.create')
})

/** Both writes change this connection's scope list, which the Connections tab shows behind the dialog. */
async function refreshLists() {
  await queryClient.invalidateQueries({ queryKey: ['/v1/connections/{id}/scopes'] })
  void queryClient.invalidateQueries({ queryKey: ['/v1/connectors'] })
}

async function submit() {
  if (!canSubmit.value || saving.value) return
  saving.value = true
  submitError.value = null
  try {
    if (props.scope) {
      const body: UpdateConnectorScopeRequest = {
        include: membership.value.include,
        exclude: membership.value.exclude,
        includeArchived: membership.value.includeArchived,
        includeForks: membership.value.includeForks,
        syncIntervalMinutes: intervalMinutes.value,
      }
      if (isGitlab.value) body.recursive = recursive.value
      const res = await api.patch('/v1/scopes/{id}', { path: { id: props.scope.id }, body })
      await refreshLists()
      emit('saved', res.scope)
    } else {
      const body: CreateConnectorScopeRequest = {
        kind: kind.value,
        scopeType: scopeTypeOf(props.node),
        externalId: props.node.id,
        include: membership.value.include,
        exclude: membership.value.exclude,
        includeArchived: membership.value.includeArchived,
        includeForks: membership.value.includeForks,
        projectId: projectId.value,
        syncIntervalMinutes: intervalMinutes.value,
      }
      if (isGitlab.value) body.recursive = recursive.value
      const res = await api.post('/v1/connections/{id}/scopes', { path: { id: props.connection.id }, body })
      await refreshLists()
      emit('created', res.scope)
    }
  } catch (e) {
    submitError.value = errorMessage(e, t)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="space-y-4">
    <Button variant="ghost" size="sm" class="-ms-2" @click="emit('cancel')">
      <ArrowLeft class="size-3.5" aria-hidden="true" /> {{ t('common.back') }}
    </Button>

    <!-- What is being bound: the tree already chose it, so it is a fact here, not a field. -->
    <div class="rounded-lg border p-3">
      <p class="text-muted-foreground text-xs">{{ t('connectors.scopes.namespace') }}</p>
      <p class="mt-1 flex min-w-0 flex-wrap items-center gap-2">
        <span class="truncate font-mono text-sm" :title="node.label">{{ node.label }}</span>
        <Badge variant="outline">{{ t(`connectors.scopes.namespaceType.${node.type}`) }}</Badge>
      </p>
      <p class="text-muted-foreground mt-0.5 truncate font-mono text-xs" :title="node.id">{{ node.id }}</p>
    </div>

    <div class="grid gap-3 sm:grid-cols-2">
      <!-- A scope's project never moves: an edit shows where the children land, it does not offer a move. -->
      <div class="block space-y-1">
        <span class="text-sm font-medium">{{ t('connectors.link.project') }}</span>
        <p v-if="editing" class="rounded-md border px-3 py-2 text-sm">{{ projectName }}</p>
        <Select v-else v-model="projectId">
          <SelectTrigger class="w-full" :aria-label="t('connectors.link.project')"><SelectValue :placeholder="t('connectors.link.pickProject')" /></SelectTrigger>
          <SelectContent>
            <SelectItem v-for="project in projects.items" :key="project.projectId" :value="project.projectId">{{ project.name }}</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <label class="block space-y-1">
        <span class="text-sm font-medium">{{ t('connectors.interval') }}</span>
        <Input v-model="intervalText" type="number" inputmode="numeric" min="5" max="10080" :placeholder="t('connectors.intervalManual')" />
        <span v-if="intervalInvalid" class="text-destructive block text-xs" role="alert">{{ t('connectors.scopes.intervalInvalid') }}</span>
        <span v-else class="text-muted-foreground block text-xs">{{ t('connectors.intervalHint') }}</span>
      </label>
    </div>

    <div class="grid gap-3 sm:grid-cols-2">
      <label class="block space-y-1">
        <span class="text-sm font-medium">{{ t('connectors.scopes.include') }}</span>
        <Textarea v-model="includeText" rows="3" class="font-mono text-xs" spellcheck="false" :placeholder="t('connectors.scopes.includePlaceholder')" />
        <span class="text-muted-foreground block text-xs">{{ t('connectors.scopes.includeHint') }}</span>
      </label>
      <label class="block space-y-1">
        <span class="text-sm font-medium">{{ t('connectors.scopes.exclude') }}</span>
        <Textarea v-model="excludeText" rows="3" class="font-mono text-xs" spellcheck="false" :placeholder="t('connectors.scopes.excludePlaceholder')" />
        <span class="text-muted-foreground block text-xs">{{ t('connectors.scopes.excludeHint') }}</span>
      </label>
    </div>

    <div class="space-y-2">
      <label v-if="isGitlab" class="flex items-center gap-2 text-sm">
        <Checkbox v-model="recursive" :aria-label="t('connectors.scopes.subgroups')" />
        {{ t('connectors.scopes.subgroups') }}
      </label>
      <label class="flex items-center gap-2 text-sm">
        <Checkbox v-model="includeArchived" :aria-label="t('connectors.scopes.archived')" />
        {{ t('connectors.scopes.archived') }}
      </label>
      <label class="flex items-center gap-2 text-sm">
        <Checkbox v-model="includeForks" :aria-label="t('connectors.scopes.forks')" />
        {{ t('connectors.scopes.forks') }}
      </label>
    </div>

    <!-- What the server says the membership matches, in its own words when it refuses.
         The announcement lives in the always-mounted region above; this block is the visible half. -->
    <p class="sr-only" role="status">{{ announcement }}</p>
    <div v-if="preview || previewError" class="rounded-lg border p-3">
      <p v-if="previewError" class="text-destructive text-sm" role="alert">{{ previewError }}</p>
      <template v-else-if="preview">
        <p class="text-sm font-medium">{{ t('connectors.scopes.previewResult', { matched: preview.matched, total: preview.total }) }}</p>
        <p v-if="preview.error" class="text-destructive mt-1 text-xs" role="alert">{{ preview.error }}</p>
        <ul v-else-if="shown && shown.names.length" class="text-muted-foreground mt-1.5 space-y-0.5 font-mono text-xs">
          <li v-for="name in shown.names" :key="name" class="truncate" :title="name">{{ name }}</li>
        </ul>
        <p v-else-if="!preview.error" class="text-muted-foreground mt-1 text-xs">{{ t('connectors.scopes.previewEmpty') }}</p>
        <p v-if="shown && shown.more > 0" class="text-muted-foreground mt-1 text-xs">
          {{ t('connectors.scopes.previewMore', { count: shown.more }, shown.more) }}
        </p>
      </template>
    </div>

    <p v-if="submitError" class="text-destructive text-xs" role="alert">{{ submitError }}</p>

    <div class="flex flex-wrap items-center justify-end gap-2">
      <Button variant="outline" :disabled="previewing || saving" @click="runPreview">
        <Loader2 v-if="previewing" class="size-4 animate-spin" aria-hidden="true" />
        {{ previewing ? t('connectors.scopes.previewing') : t('connectors.scopes.preview') }}
      </Button>
      <Button :disabled="!canSubmit || saving" @click="submit">
        <Loader2 v-if="saving" class="size-4 animate-spin" aria-hidden="true" />
        {{ submitLabel }}
      </Button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQueries, useQuery } from '@tanstack/vue-query'
import { toast } from 'vue-sonner'
import { AI_SKILL_INSTRUCTIONS_MAX, type SkillProposalSummary } from '@knowledge/contracts'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@knowledge/ui/dialog'
import { Textarea } from '@knowledge/ui/textarea'
import { apiQueryOptions, isApiRequestError, useApiMutation } from '@/shared/api/queries'
import { getWorkspaceId } from '@/shared/api/api'
import { formatDateTime } from '@/shared/utils/format'
import SkillAudience from './SkillAudience.vue'

const { t } = useI18n()
const query = useQuery({
  ...apiQueryOptions('/v1/ai/skill-proposals', { query: { workspaceId: getWorkspaceId() } }),
  staleTime: 0,
  gcTime: 0,
})
const proposals = computed(() => query.data.value?.proposals ?? [])
const pending = computed(() => proposals.value.filter(p => p.status === 'pending'))
const decided = computed(() => proposals.value.filter(p => p.status !== 'pending'))
const selected = ref<string>()
const proposal = computed(() => query.isError.value ? undefined : proposals.value.find(p => p.id === selected.value))
const editing = ref<{ edit: number; instructions: string }>()
const update = useApiMutation('patch', '/v1/ai/skill-proposals/{id}')
const decide = useApiMutation('post', '/v1/ai/skill-proposals/{id}/decision', {
  invalidates: () => [['/v1/ai/skills']],
})
const busy = computed(() => update.isPending.value || decide.isPending.value || query.isFetching.value)
const conflict = ref(false)

// Only read cited facts for the open review. A failed or withdrawn citation
// must never fall back to a cached excerpt or its id.
const evidence = useQueries({
  queries: computed(() => {
    const row = proposal.value
    if (!row) return []
    return row.evidenceIds.map(memoryId => ({
      ...apiQueryOptions('/v1/memory/banks/{id}/memories/{memoryId}', { path: { id: row.bankId, memoryId } }),
      retry: false, staleTime: 0, gcTime: 0,
    }))
  }),
})
const facts = computed(() => evidence.value.flatMap(q => q.isSuccess && !q.isFetching ? [q.data.text] : []))

async function open(id: string) {
  conflict.value = false
  editing.value = undefined
  const result = await query.refetch()
  if (result.isError) return
  if (result.data?.proposals.some(p => p.id === id)) selected.value = id
  else toast.error(t('ai.learning.gone'))
}

async function submit(row: SkillProposalSummary, action: 'edit' | 'approve' | 'reject') {
  const path = { id: row.id }
  try {
    if (action === 'edit') {
      if (!editing.value) return
      await update.mutateAsync({ path, body: editing.value })
      editing.value = undefined
      conflict.value = false
    } else {
      await decide.mutateAsync({ path, body: { edit: row.edit, decision: action } })
      selected.value = undefined
    }
    toast.success(t(`ai.learning.done.${action}`))
  } catch (e) {
    if (!isApiRequestError(e) || ![403, 404, 409].includes(e.status)) {
      toast.error((e as Error).message)
      return
    }
    editing.value = undefined
    conflict.value = e.status === 409
    if (!conflict.value) toast.error(t('ai.learning.gone'))
  }
  await query.refetch()
}
</script>

<template>
  <div class="space-y-4 text-sm">
    <p v-if="query.isPending.value" role="status">{{ t('common.loading') }}</p>
    <p v-else-if="query.isError.value" role="alert">
      {{ t('common.unknownError') }}
      <Button variant="outline" size="sm" @click="query.refetch()">{{ t('common.retry') }}</Button>
    </p>
    <template v-else>
      <div v-for="group in [{ title: 'pending', rows: pending }, { title: 'recent', rows: decided }]" :key="group.title">
        <h2 v-if="group.rows.length" class="mb-2 font-medium">{{ t(`ai.learning.${group.title}`) }}</h2>
        <p v-else-if="group.title === 'pending'" class="text-muted-foreground">{{ t('ai.learning.empty') }}</p>
        <ul v-if="group.rows.length" class="divide-y rounded-md border">
          <li v-for="row in group.rows" :key="row.id" class="flex flex-wrap items-center gap-3 p-3">
            <div class="min-w-0 grow basis-48 wrap-anywhere">
              <p class="font-medium">{{ row.name }}</p>
              <p class="text-muted-foreground text-xs">
                <SkillAudience :item="row" /> · {{ row.agentKey }} · {{ formatDateTime(row.decidedAt ?? row.createdAt) }}
              </p>
            </div>
            <Badge v-if="row.stale" variant="outline">{{ t('ai.learning.outdated') }}</Badge>
            <Badge v-else-if="row.status !== 'pending'" variant="secondary">{{ t(`ai.learning.status.${row.status}`) }}</Badge>
            <Button size="sm" variant="outline" :disabled="busy" @click="open(row.id)">
              {{ row.canReview ? t('ai.learning.review') : t('common.details') }}
            </Button>
          </li>
        </ul>
      </div>
    </template>

    <Dialog :open="!!selected" @update:open="v => { if (!v) selected = undefined }">
      <DialogContent class="wrap-anywhere sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle class="pr-6">{{ proposal?.name ?? t('ai.learning.proposals') }}</DialogTitle>
          <DialogDescription v-if="proposal">
            <SkillAudience :item="proposal" /> · {{ proposal.agentKey }} · {{ t(`ai.learning.mode.${proposal.mode}`) }}
          </DialogDescription>
          <DialogDescription v-else>{{ t('ai.learning.gone') }}</DialogDescription>
        </DialogHeader>
        <template v-if="proposal">
          <p v-if="conflict && !proposal.stale" role="alert">{{ t('ai.learning.conflict') }}</p>
          <p v-if="proposal.stale" role="alert">{{ t('ai.learning.stale') }}</p>
          <p v-else-if="proposal.status !== 'pending'" class="font-medium">{{ t(`ai.learning.status.${proposal.status}`) }}</p>
          <p v-else-if="proposal.mode === 'off'">{{ t('ai.learning.blocked') }}</p>
          <p v-else-if="!proposal.canReview">{{ t('ai.learning.readOnly') }}</p>
          <p class="text-sm">{{ proposal.rationale }}</p>
          <div class="space-y-2 text-sm">
            <h3 class="font-medium">{{ t(`ai.learning.${proposal.action}`) }}</h3>
            <p v-if="proposal.action === 'create' && proposal.targetId">{{ t('ai.learning.reference') }}</p>
            <p v-if="proposal.baseRevision" class="text-muted-foreground text-xs">
              {{ t('ai.learning.base', { date: formatDateTime(proposal.baseRevision) }) }}
            </p>
            <template v-if="proposal.action === 'patch'">
              <del class="bg-panel-caution/10 text-panel-caution-ink block rounded-md p-3 whitespace-pre-wrap">{{ proposal.before }}</del>
              <ins class="bg-panel-tip/10 text-panel-tip-ink block rounded-md p-3 whitespace-pre-wrap no-underline">{{ proposal.instructions }}</ins>
            </template>
            <p v-else class="bg-muted rounded-md p-3 whitespace-pre-wrap">{{ proposal.instructions }}</p>
          </div>
          <div v-if="facts.length" class="space-y-1 text-sm">
            <h3 class="font-medium">{{ t('ai.learning.evidence') }}</h3>
            <blockquote v-for="(fact, i) in facts" :key="i" class="text-muted-foreground border-l pl-3 whitespace-pre-wrap">{{ fact }}</blockquote>
          </div>
          <template v-if="proposal.canReview">
            <label v-if="editing" class="space-y-1 text-sm">
              {{ t('ai.learning.draft') }}
              <Textarea v-model="editing.instructions" :maxlength="AI_SKILL_INSTRUCTIONS_MAX" rows="6" :disabled="busy" />
            </label>
            <DialogFooter v-if="editing">
              <Button variant="outline" :disabled="busy" @click="editing = undefined">{{ t('common.cancel') }}</Button>
              <Button :disabled="busy || !editing.instructions.trim()" @click="submit(proposal, 'edit')">{{ t('common.save') }}</Button>
            </DialogFooter>
            <DialogFooter v-else>
              <Button variant="ghost" :disabled="busy" @click="submit(proposal, 'reject')">{{ t('ai.learning.reject') }}</Button>
              <Button v-if="!proposal.stale" variant="outline" :disabled="busy" @click="editing = { edit: proposal.edit, instructions: proposal.instructions }">
                {{ t('common.edit') }}
              </Button>
              <Button v-if="proposal.canApprove" :disabled="busy" @click="submit(proposal, 'approve')">{{ t('ai.learning.approve') }}</Button>
            </DialogFooter>
          </template>
        </template>
      </DialogContent>
    </Dialog>
  </div>
</template>

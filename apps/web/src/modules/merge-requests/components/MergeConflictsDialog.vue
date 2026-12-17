<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import { useQueryClient } from '@tanstack/vue-query'
import { Check, ChevronLeft, ChevronRight, FileText, GitMerge } from 'lucide-vue-next'
import type { MergeGateConflictDetails, MergeRequestConflictPage } from '@knowledge/contracts'
import { isApiRequestError, useApiMutation } from '@/shared/api/queries'
import { Button } from '@knowledge/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@knowledge/ui/dialog'
import { Textarea } from '@knowledge/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger } from '@knowledge/ui/select'
import { assembled, content, createDraft, remaining, unresolved, type PageDraft } from '../model/conflict-resolution'
import ConflictComparison from './ConflictComparison.vue'

const props = defineProps<{
  mergeRequestId: string
  pages: MergeRequestConflictPage[]
  hiddenPages: number
  targetBranch: string
  sourceBranch: string
}>()
const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{ updated: [] }>()

const { t } = useI18n()
const queryClient = useQueryClient()

const drafts = ref<PageDraft[]>([])
const pageId = ref('')
const position = ref(0)
const review = ref<HTMLElement>()
const showPage = ref(false)
const confirmDiscard = ref(false)
const active = computed(() => drafts.value.find(d => d.page.documentId === pageId.value))
const fullPage = computed(() => showPage.value || active.value?.manual !== undefined || !active.value?.conflicts.length)
const left = computed(() => drafts.value.reduce((sum, d) => sum + remaining(d), 0))

function selectPage(draft: PageDraft, index = draft.conflicts.findIndex(unresolved)) {
  pageId.value = draft.page.documentId
  position.value = Math.max(0, index)
  showPage.value = false
  confirmDiscard.value = false
}

// A background refresh must preserve work on unchanged pages. Rebuild only
// drafts whose pinned source or target moved, including after a stale write.
watch(
  () => open.value ? props.pages : undefined,
  pages => {
    if (!pages) return
    const previous = new Map(drafts.value.map(d => [d.page.documentId, d]))
    drafts.value = pages.map(page => {
      const old = previous.get(page.documentId)
      if (old && old.page.targetHeadRevisionId === page.targetHeadRevisionId &&
          old.page.sourceHeadRevisionId === page.sourceHeadRevisionId) {
        return { ...old, page }
      }
      return createDraft(page, props.targetBranch, props.sourceBranch)
    })
    const current = active.value
    if (!current && drafts.value[0]) selectPage(drafts.value[0])
    else if (current && previous.get(pageId.value)?.conflicts !== current.conflicts) selectPage(current)
  },
  { immediate: true },
)

function status(count: number) {
  return count ? t('mr.branch.left', { n: count }, count) : t('mr.branch.resolved')
}

function changePage(id: string) {
  const draft = drafts.value.find(d => d.page.documentId === id)
  if (draft) selectPage(draft)
}

const nextOpen = computed(() => {
  const current = active.value
  if (!current || !left.value) return
  const next = current.conflicts.findIndex((c, i) => i > position.value && unresolved(c))
  if (current.manual === undefined && next >= 0) return { draft: current, index: next }
  const start = drafts.value.indexOf(current) + 1
  const ordered = [...drafts.value.slice(start), ...drafts.value.slice(0, start - 1)]
  const draft = ordered.find(d => remaining(d) > 0)
  if (draft) return { draft, index: draft.conflicts.findIndex(unresolved) }
  const index = current.conflicts.findIndex(unresolved)
  if (current.manual === undefined && index >= 0 && (index !== position.value || fullPage.value)) {
    return { draft: current, index }
  }
})

async function goToNext() {
  const next = nextOpen.value
  if (!next) return
  selectPage(next.draft, next.index)
  await nextTick()
  review.value?.focus()
}

function editPage(draft: PageDraft, value: string | number) {
  draft.manual = value === assembled(draft) ? undefined : String(value)
  confirmDiscard.value = false
}

function backToChoices(draft: PageDraft) {
  if (draft.manual !== undefined && !confirmDiscard.value) {
    confirmDiscard.value = true
    return
  }
  draft.manual = undefined
  selectPage(draft, position.value)
}

const conflictsKey = () => ['/v1/merge-requests/{id}/conflicts', { id: props.mergeRequestId }]
const update = useApiMutation('post', '/v1/merge-requests/{id}/update-branch', {
  invalidates: () => [
    conflictsKey(),
    ['/v1/merge-requests'],
    ['/v1/documents/{id}/merge-requests'],
    ['/v1/merge-requests/{id}', { id: props.mergeRequestId }],
    ['/v1/merge-requests/{id}/diff'],
    ['/v1/merge-requests/{id}/checks'],
  ],
})

const canSubmit = computed(() =>
  left.value === 0 && !props.hiddenPages && drafts.value.length > 0 &&
  !confirmDiscard.value && !update.isPending.value,
)

function submit() {
  if (!canSubmit.value) return
  update.mutate(
    {
      path: { id: props.mergeRequestId },
      body: {
        resolutions: drafts.value.map(draft => ({
          documentId: draft.page.documentId,
          targetHeadRevisionId: draft.page.targetHeadRevisionId,
          sourceHeadRevisionId: draft.page.sourceHeadRevisionId,
          content: content(draft),
        })),
      },
    },
    {
      onSuccess: () => {
        toast.success(t('mr.branch.updated'))
        open.value = false
        emit('updated')
      },
      onError: (e) => {
        const reason = isApiRequestError(e) ? (e.payload.details as Partial<MergeGateConflictDetails> | undefined)?.reason : undefined
        if (reason === 'diverged' || reason === 'conflict') {
          toast.error(t('mr.branch.stale'))
          void queryClient.invalidateQueries({ queryKey: conflictsKey() })
        } else toast.error(e.message)
      },
    },
  )
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent
      v-if="active"
      class="flex h-dvh max-h-dvh w-full max-w-5xl flex-col gap-0 overflow-hidden rounded-none p-0 sm:h-auto sm:max-h-[calc(100dvh-2rem)] sm:w-[calc(100vw-2rem)] sm:rounded-xl"
    >
      <DialogHeader class="gap-1 border-b py-4 pr-12 pl-4 sm:pl-6">
        <DialogTitle class="text-lg">{{ t('mr.branch.resolveTitle') }}</DialogTitle>
        <DialogDescription class="line-clamp-3 text-pretty">
          {{ t('mr.branch.resolveDesc', { target: targetBranch, source: sourceBranch }) }}
        </DialogDescription>
      </DialogHeader>

      <div class="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-4 py-2.5 sm:px-6">
        <Select v-if="drafts.length > 1" :model-value="pageId" @update:model-value="changePage">
          <SelectTrigger size="sm" class="max-w-full min-w-0 bg-card sm:max-w-[45%]" :aria-label="t('mr.pagesIndex')">
            <FileText class="size-4" aria-hidden="true" />
            <span class="truncate" :title="active.page.title">{{ active.page.title || t('mr.untitledPage') }}</span>
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="d in drafts" :key="d.page.documentId" :value="d.page.documentId">
              <span class="max-w-[48vw] truncate">{{ d.page.title || t('mr.untitledPage') }}</span>
              <span class="ml-auto text-xs text-muted-foreground">{{ status(remaining(d)) }}</span>
            </SelectItem>
          </SelectContent>
        </Select>
        <h3 v-else class="flex min-w-0 items-center gap-2 text-sm font-medium sm:max-w-[45%]">
          <FileText class="size-4 shrink-0" aria-hidden="true" />
          <span class="truncate" :title="active.page.title">{{ active.page.title || t('mr.untitledPage') }}</span>
        </h3>
        <div v-if="!fullPage" class="flex items-center gap-1">
          <Button
            v-if="active.conflicts.length > 1" size="icon-sm" variant="ghost"
            :disabled="position === 0" :aria-label="t('mr.branch.previous')" @click="position--"
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <span class="text-sm tabular-nums" aria-live="polite">
            {{ t('mr.branch.position', { n: position + 1, total: active.conflicts.length }) }}
          </span>
          <Button
            v-if="active.conflicts.length > 1" size="icon-sm" variant="ghost"
            :disabled="position + 1 === active.conflicts.length" :aria-label="t('mr.branch.next')" @click="position++"
          >
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
        <Button v-if="!fullPage" class="ml-auto" size="sm" variant="ghost" @click="showPage = true">
          {{ t('mr.branch.fullPage') }}
        </Button>
        <Button
          v-else-if="active.conflicts.length && !confirmDiscard"
          class="ml-auto" size="sm" variant="ghost" @click="backToChoices(active)"
        >
          <ChevronLeft aria-hidden="true" /> {{ t('mr.branch.toChoices') }}
        </Button>
      </div>

      <div
        :key="[pageId, position, fullPage, active.page.targetHeadRevisionId, active.page.sourceHeadRevisionId].join(':')"
        ref="review"
        tabindex="-1"
        role="region"
        :aria-label="active.page.title || t('mr.untitledPage')"
        class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 outline-none sm:flex-initial sm:p-6"
      >
        <fieldset :disabled="update.isPending.value" class="min-w-0 space-y-3">
          <template v-if="fullPage">
            <div v-if="confirmDiscard" class="kn-callout-warning flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm">
              <p class="mr-auto">{{ t('mr.branch.discardQuestion') }}</p>
              <Button size="sm" variant="outline" @click="confirmDiscard = false">{{ t('common.cancel') }}</Button>
              <Button size="sm" variant="destructive" @click="backToChoices(active)">{{ t('common.discard') }}</Button>
            </div>
            <p v-else-if="remaining(active)" class="text-sm text-muted-foreground">{{ t('mr.branch.removeMarkers') }}</p>
            <Textarea
              :model-value="content(active)"
              :aria-label="t('mr.branch.pageLabel', { title: active.page.title || t('mr.untitledPage') })"
              spellcheck="false"
              class="h-[55dvh] resize-none field-sizing-fixed font-mono leading-6"
              @update:model-value="editPage(active, $event)"
            />
          </template>
          <ConflictComparison
            v-else
            :model-value="active.conflicts[position]!"
            :target-branch="targetBranch"
            :source-branch="sourceBranch"
            :hunk="active.page.hunks[position]!"
            :after="active.conflicts[position + 1]?.before ?? active.tail"
            @update:model-value="active.conflicts[position] = $event"
          />
        </fieldset>
      </div>

      <p v-if="hiddenPages > 0" class="kn-callout-warning px-4 py-2 text-sm sm:px-6">{{ t('mr.branch.hiddenBlock') }}</p>
      <footer class="flex flex-wrap items-center gap-2 border-t px-4 py-3 sm:px-6">
        <span
          role="status" class="mr-auto flex items-center gap-1.5 text-sm font-medium tabular-nums"
          :class="left ? 'text-muted-foreground' : 'text-panel-tip-ink'"
        >
          <Check v-if="!left" class="size-4" aria-hidden="true" /> {{ status(left) }}
        </span>
        <Button variant="ghost" class="hidden sm:inline-flex" @click="open = false">{{ t('common.close') }}</Button>
        <Button
          v-if="nextOpen"
          @click="goToNext"
        >
          {{ t('mr.branch.nextOpen') }} <ChevronRight aria-hidden="true" />
        </Button>
        <Button v-else :disabled="!canSubmit" @click="submit">
          <GitMerge aria-hidden="true" /> {{ update.isPending.value ? t('common.saving') : t('mr.branch.update') }}
        </Button>
      </footer>
    </DialogContent>
  </Dialog>
</template>

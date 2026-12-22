<script setup lang="ts">
// Feature 05 (docs/features/05): revision DAG + inline compare.
import { useI18n } from 'vue-i18n'
import { labelFor } from '@/shared/i18n/labels'
import { formatDateTime } from '@/shared/utils/format'
import { computed, onMounted, ref, watch } from 'vue'
import { RouterLink, type LocationQueryRaw } from 'vue-router'
import { useQueryClient } from '@tanstack/vue-query'
import type {
  CompareResponse,
  ListBranchesResponse,
  ListRevisionsResponse,
  RevisionNode,
} from '@knowledge/contracts'
import { toast } from 'vue-sonner'
import { api, fetchApi } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { confirm } from '@knowledge/ui/confirm'
import { statusVariant } from '@/shared/api/api'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { Skeleton } from '@knowledge/ui/skeleton'
import { RadioGroup, RadioGroupItem } from '@knowledge/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@knowledge/ui/select'
import { Card, CardContent, CardHeader, CardTitle } from '@knowledge/ui/card'
import { DiffView } from '@/entities/document'
import { UserChip } from '@/entities/person'
import { ApiChangesPanel } from '@/entities/api-operation'

const { t } = useI18n()

// `sourceBacked` (#674): the page follows a source and the reader may act on
// it, so an earlier revision offers Restore — which pauses the source.
const props = defineProps<{ documentId: string; readerQuery?: LocationQueryRaw; sourceBacked?: boolean }>()
const revisionLink = (revision: string) => ({
  path: `/documents/${props.documentId}`,
  query: { ...props.readerQuery, tab: 'revisions', revision },
})
const emit = defineEmits<{ restored: [] }>()
const queryClient = useQueryClient()

const revisions = ref<RevisionNode[] | null>(null)
const branches = ref<ListBranchesResponse['branches']>([])
const branchFilter = ref<string>('')
// reka-ui reserves '' as the Select's "cleared" value and rejects it on an
// item, so the all-branches choice rides a sentinel.
const ALL_BRANCHES = '__all__'
const branchModel = computed({
  get: () => branchFilter.value || ALL_BRANCHES,
  set: (v: string) => {
    branchFilter.value = v === ALL_BRANCHES ? '' : v
  },
})
const from = ref<string>('')
const to = ref<string>('')
const compare = ref<CompareResponse | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)

async function load() {
  const path = { id: props.documentId }
  const [revs, brs] = (await Promise.all([
    fetchApi(queryClient, '/v1/documents/{id}/revisions', {
      path,
      query: branchFilter.value ? { branch: branchFilter.value } : {},
    }),
    fetchApi(queryClient, '/v1/documents/{id}/branches', { path }),
  ])) as [ListRevisionsResponse, ListBranchesResponse]
  revisions.value = [...revs.revisions].reverse() // newest first
  branches.value = brs.branches
}

async function runCompare() {
  if (!from.value || !to.value || from.value === to.value) return
  busy.value = true
  error.value = null
  try {
    compare.value = await fetchApi(queryClient, '/v1/documents/{id}/compare', {
      path: { id: props.documentId },
      query: { from: from.value, to: to.value, mode: 'merge-base' },
    })
  } catch (e) {
    error.value = (e as Error).message
    compare.value = null
  } finally {
    busy.value = false
  }
}

/** Newest first, and a source-backed page has one branch: the first readable row is the head. */
const headId = computed(() => revisions.value?.find((r) => r.contentHash)?.revisionId ?? null)

// Working branches are `draft/<userId>` or `draft/<userId>-<n>` (#1054): show the person, not the UUID.
const DRAFT_BRANCH = /^draft\/([0-9a-f-]{36})(?:-(\d+))?$/i
function draftBranch(name: string | null | undefined): { userId: string; n: number | null } | null {
  const m = name ? DRAFT_BRANCH.exec(name) : null
  if (!m) return null
  return { userId: m[1]!, n: m[2] ? Number(m[2]) : null }
}
function draftLabel(name: string | null | undefined): string {
  const d = draftBranch(name)
  return d?.n ? t('revisions.draftNumbered', { n: d.n }) : t('revisions.draft')
}

const restoring = ref<string | null>(null)
async function restore(r: RevisionNode) {
  const ok = await confirm({
    title: t('sources.restore.title', { n: r.revisionNumber }),
    description: t('sources.restore.body'),
    action: t('sources.restore.action'),
  })
  if (!ok) return
  restoring.value = r.revisionId
  try {
    await api.post('/v1/documents/{id}/source/restore', { path: { id: props.documentId }, body: { revisionId: r.revisionId } })
    toast.success(t('sources.restore.done', { n: r.revisionNumber }))
    await load()
    emit('restored')
  } catch (e) {
    toast.error(errorMessage(e, t))
  } finally {
    restoring.value = null
  }
}

onMounted(() => void load())
watch(branchFilter, () => void load())
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center gap-2">
      <Select v-model="branchModel">
        <SelectTrigger size="sm" class="text-sm" :aria-label="t('revisions.filterByBranch')">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem :value="ALL_BRANCHES">{{ t('revisions.allBranches') }}</SelectItem>
          <SelectItem v-for="b in branches" :key="b.branchId" :value="b.name">{{ b.name }}</SelectItem>
        </SelectContent>
      </Select>
      <Button size="sm" :disabled="!from || !to || from === to || busy" @click="runCompare">
        {{ busy ? t('revisions.comparing') : t('revisions.compareSelected') }}
      </Button>
      <span class="text-xs text-muted-foreground">{{ t('revisions.pickFromTo') }}</span>
    </div>

    <div v-if="!revisions" class="space-y-2">
      <Skeleton v-for="i in 3" :key="i" class="h-10 w-full" />
    </div>

    <template v-else>
      <div class="overflow-x-auto rounded-lg border max-sm:hidden">
        <!-- Hash, message and parents give way on a phone (#1054): the row keeps
             what picks a revision — number, branch, status, date, View. -->
        <table class="w-full text-sm">
          <thead>
            <tr class="border-b text-left text-xs text-muted-foreground">
              <th class="px-2 py-2">{{ t('revisions.from') }}</th>
              <th class="px-2 py-2">{{ t('revisions.to') }}</th>
              <th class="px-3 py-2">#</th>
              <th class="px-3 py-2 max-sm:hidden">{{ t('revisions.revision') }}</th>
              <th class="px-3 py-2">{{ t('revisions.branch') }}</th>
              <th class="px-3 py-2">{{ t('revisions.status') }}</th>
              <th class="px-3 py-2 max-sm:hidden">{{ t('revisions.message') }}</th>
              <th class="px-3 py-2 max-sm:hidden">{{ t('revisions.parents') }}</th>
              <th class="px-3 py-2">{{ t('revisions.created') }}</th>
              <th class="px-3 py-2"></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in revisions" :key="r.revisionId" class="border-b last:border-0 hover:bg-muted/40">
              <td class="px-2 py-2">
                <RadioGroup v-if="r.contentHash" v-model="from">
                  <RadioGroupItem
                    class="relative after:absolute after:-inset-1"
                    :value="r.revisionId"
                    :aria-label="t('revisions.compareFrom', { n: r.revisionNumber })"
                  />
                </RadioGroup>
              </td>
              <td class="px-2 py-2">
                <RadioGroup v-if="r.contentHash" v-model="to">
                  <RadioGroupItem
                    class="relative after:absolute after:-inset-1"
                    :value="r.revisionId"
                    :aria-label="t('revisions.compareTo', { n: r.revisionNumber })"
                  />
                </RadioGroup>
              </td>
              <td class="px-3 py-2">{{ r.revisionNumber }}</td>
              <td class="px-3 py-2 font-mono text-xs max-sm:hidden">{{ r.revisionId.slice(0, 8) }}</td>
              <td class="px-3 py-2">
                <span v-if="draftBranch(r.branch)" class="inline-flex min-w-0 items-center gap-1.5" :title="r.branch ?? undefined">
                  <span class="shrink-0">{{ draftLabel(r.branch) }} ·</span>
                  <UserChip :user-id="draftBranch(r.branch)?.userId ?? ''" size="sm" />
                </span>
                <template v-else>{{ r.branch ?? '—' }}</template>
              </td>
              <td class="px-3 py-2"><Badge :variant="statusVariant(r.status)">{{ labelFor(t, 'revisionStatus', r.status) }}</Badge></td>
              <td class="max-w-48 px-3 py-2 text-muted-foreground max-sm:hidden">
                <span class="block truncate">{{ r.message ?? '—' }}</span>
                <!-- Published from a shared draft (#80): who wrote in it since the publish before. -->
                <span
                  v-if="r.coAuthorIds.length"
                  class="kn-collab-presence mt-1"
                  role="group"
                  :aria-label="t('revisions.coAuthors', { n: r.coAuthorIds.length }, r.coAuthorIds.length)"
                >
                  <UserChip v-for="id in r.coAuthorIds" :key="id" :user-id="id" size="sm" avatar-only />
                </span>
              </td>
              <td class="px-3 py-2 font-mono text-xs text-muted-foreground max-sm:hidden">
                {{ r.parentRevisionIds.map((p) => p.slice(0, 8)).join(', ') || '—' }}
              </td>
              <td class="px-3 py-2 text-xs text-muted-foreground">{{ formatDateTime(r.createdAt) }}</td>
              <td class="px-3 py-2">
                <RouterLink
                  v-if="r.contentHash"
                  :to="revisionLink(r.revisionId)"
                  class="text-xs hover:underline"
                >
                  {{ t('revisions.view') }}
                </RouterLink>
                <button
                  v-if="sourceBacked && r.contentHash && r.revisionId !== headId"
                  type="button"
                  class="ml-3 rounded-sm text-xs outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
                  :disabled="restoring !== null"
                  @click="restore(r)"
                >
                  {{ t('sources.restore.row') }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- #1054: below sm the table cannot fit a phone panel, so each revision is a
           two-line row: pick, number, branch and View, then status and date. -->
      <ul class="divide-y rounded-lg border sm:hidden">
        <li v-for="r in revisions" :key="r.revisionId" class="space-y-1.5 px-3 py-2">
          <div class="flex min-w-0 items-center gap-2">
            <RadioGroup v-if="r.contentHash" v-model="from" class="shrink-0">
              <RadioGroupItem
                class="relative after:absolute after:-inset-1"
                :value="r.revisionId"
                :aria-label="t('revisions.compareFrom', { n: r.revisionNumber })"
              />
            </RadioGroup>
            <RadioGroup v-if="r.contentHash" v-model="to" class="shrink-0">
              <RadioGroupItem
                class="relative after:absolute after:-inset-1"
                :value="r.revisionId"
                :aria-label="t('revisions.compareTo', { n: r.revisionNumber })"
              />
            </RadioGroup>
            <span class="shrink-0 text-sm">#{{ r.revisionNumber }}</span>
            <!-- The owner as an avatar only: their name is in its card, and the
                 row has no room for it beside the radios and View. -->
            <span
              v-if="draftBranch(r.branch)"
              class="inline-flex min-w-0 items-center gap-1.5 text-sm"
              :title="r.branch ?? undefined"
            >
              <span class="truncate">{{ draftLabel(r.branch) }}</span>
              <UserChip :user-id="draftBranch(r.branch)?.userId ?? ''" size="sm" avatar-only />
            </span>
            <span v-else class="min-w-0 truncate text-sm" :title="r.branch ?? undefined">{{ r.branch ?? '—' }}</span>
            <span class="ml-auto flex shrink-0 items-center gap-3">
              <RouterLink
                v-if="r.contentHash"
                :to="revisionLink(r.revisionId)"
                class="text-xs hover:underline"
              >
                {{ t('revisions.view') }}
              </RouterLink>
              <button
                v-if="sourceBacked && r.contentHash && r.revisionId !== headId"
                type="button"
                class="rounded-sm text-xs outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
                :disabled="restoring !== null"
                @click="restore(r)"
              >
                {{ t('sources.restore.row') }}
              </button>
            </span>
          </div>
          <div class="flex min-w-0 items-center gap-1.5">
            <!-- The date tells revisions apart, so the badge is what gives way. -->
            <Badge :variant="statusVariant(r.status)" class="min-w-0 shrink" :title="labelFor(t, 'revisionStatus', r.status)">
              <span class="truncate">{{ labelFor(t, 'revisionStatus', r.status) }}</span>
            </Badge>
            <span class="shrink-0 text-xs text-muted-foreground">{{ formatDateTime(r.createdAt) }}</span>
          </div>
        </li>
      </ul>
    </template>

    <p v-if="error" class="text-sm text-destructive">{{ error }}</p>

    <Card v-if="compare">
      <CardHeader>
        <CardTitle class="text-base">
          {{ t('revisions.compareTitle', { from: compare.from?.revisionId.slice(0, 8) ?? '∅', to: compare.to.revisionId.slice(0, 8) }) }}
          <span class="ml-2 text-xs font-normal text-muted-foreground">
            +{{ compare.summary.additions }} / −{{ compare.summary.deletions }}
            <template v-if="compare.mergeBaseRevisionId"> · {{ t('revisions.mergeBaseAt', { id: compare.mergeBaseRevisionId.slice(0, 8) }) }}</template>
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <DiffView :compare="compare" />
      </CardContent>
    </Card>

    <!-- A spec's classified diff (#78): the verdicts the merge request shows. -->
    <section v-if="compare?.api" class="space-y-3">
      <h3 class="text-sm font-semibold">{{ t('revisions.apiChanges') }}</h3>
      <ApiChangesPanel :diff="compare.api" :document-id="documentId" />
    </section>
  </div>
</template>

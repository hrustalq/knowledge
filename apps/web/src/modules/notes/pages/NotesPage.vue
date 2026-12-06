<script setup lang="ts">
/**
 * /notes (#1452, docs/features/88): the person's own library, across every
 * workspace they ever filed a note to — and no workspace switch in sight.
 *
 * Notes are a person's, not a workspace section, so this page carries no
 * `meta.feature` and calls `GET /v1/notes` with no `workspaceId`: the API scopes
 * the list by owner alone. It exists only when `me.notesEnabled` is true (the
 * server's ceiling AND the person's own switch); with either off, every notes
 * route 404s, so a direct visit explains itself and links to `/settings/features`
 * rather than showing a raw refusal.
 *
 * Two narrowings, both server-side: `status`, and `unfiled` — a chip, never the
 * default view. Search is the owner's own index (`/v1/notes/search`), not page
 * search; a non-empty query replaces the browse list, and clearing it returns.
 *
 * A row opens the note's own page (`/notes/:id`, #1453).
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { useInfiniteQuery, useQuery } from '@tanstack/vue-query'
import { refDebounced } from '@vueuse/core'
import { NotebookPen, Plus, Search } from 'lucide-vue-next'
import { NOTE_STATUSES, type NoteListResponse, type NoteSearchResponse } from '@knowledge/contracts'
import { apiInfiniteQueryOptions, apiQueryOptions } from '@/shared/api/queries'
import { useAuthStore } from '@/stores/auth'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import { PageLayout, PageState } from '@knowledge/ui/layout'
import NoteCreateDialog from '../components/NoteCreateDialog.vue'
import NoteRow from '../components/NoteRow.vue'
import { NOTE_STATUS_LABEL, isNoteInFlight, type NoteFiledFilter, type NoteStatusFilter } from '../model/note-ui'

const { t } = useI18n()
const auth = useAuthStore()

/** The switch, read as the API reports it: an absent value is off, never “unknown”. */
const notesOn = computed(() => auth.me?.notesEnabled === true)

/** The create dialog's one open state: the header and the first-run state share it. */
const creating = ref(false)

const ALL = 'all' as const
const statusFilter = ref<NoteStatusFilter>(ALL)
const filedFilter = ref<NoteFiledFilter>(ALL)

/* ----------------------------------------------------------------- search */

/** Typed text, and the term the request actually uses: trimmed, and 250 ms behind the keys (`@vueuse/core`, as five other modules do). */
const term = ref('')
const debouncedTerm = refDebounced(computed(() => term.value.trim()), 250)

const searching = computed(() => debouncedTerm.value !== '')
const searchQuery = useQuery(
  computed(() => ({
    ...apiQueryOptions('/v1/notes/search', { query: { q: debouncedTerm.value, limit: 50 } }),
    enabled: notesOn.value && searching.value,
  })),
)
const hits = computed(() => (searchQuery.data.value as NoteSearchResponse | undefined)?.hits ?? [])

/* ------------------------------------------------------------------- list */

/** The list is the owner's whole library: `limit` and the cursor, never a workspace. */
const browse = useInfiniteQuery(
  computed(() => ({
    ...apiInfiniteQueryOptions('/v1/notes', {
      query: {
        limit: 50,
        ...(statusFilter.value !== ALL ? { status: statusFilter.value } : {}),
        ...(filedFilter.value === 'unfiled' ? { unfiled: true } : {}),
      },
    }),
    // Only while notes are on, and not under the search view — that view is the
    // one on screen, and its own read is the live one.
    enabled: notesOn.value && !searching.value,
    // The memo list's rule (#551): poll only while something is actually moving.
    // `pages`, not a single response, is where an infinite query keeps its rows.
    refetchInterval: (q: { state: { data: unknown } }) => {
      const pages = (q.state.data as { pages?: NoteListResponse[] } | undefined)?.pages ?? []
      return pages.some((page) => page.notes.some((note) => isNoteInFlight(note.status))) ? 3000 : false
    },
  })),
)
const pages = computed(() => (browse.data.value?.pages ?? []) as NoteListResponse[])
const notes = computed(() => pages.value.flatMap((page) => page.notes))
const filtered = computed(() => statusFilter.value !== ALL || filedFilter.value === 'unfiled')

function loadMore() {
  if (browse.hasNextPage.value && !browse.isFetchingNextPage.value) void browse.fetchNextPage()
}

function clearSearch() {
  term.value = ''
}

function clearFilters() {
  statusFilter.value = ALL
  filedFilter.value = ALL
}
</script>

<template>
  <PageLayout variant="list" :title="t('notes.title')" :subtitle="t('notes.subtitle')">
    <!-- The create entry, only while the switch is on: with it off every notes
         route 404s, and a button that cannot work is worse than none. -->
    <template v-if="notesOn" #actions>
      <Button size="sm" @click="creating = true">
        <Plus class="size-4" aria-hidden="true" />
        {{ t('notes.create.cta') }}
      </Button>
    </template>

    <!-- The switch is off for this person: the page says which way out, never a
         raw 404 the rail never linked to. -->
    <PageState
      v-if="!notesOn"
      state="empty"
      :icon="NotebookPen"
      :title="t('notes.offTitle')"
      :description="t('notes.off')"
    >
      <template #actions>
        <RouterLink
          to="/settings/features"
          class="text-primary text-sm font-medium underline-offset-4 hover:underline"
        >
          {{ t('notes.offAction') }}
        </RouterLink>
      </template>
    </PageState>

    <template v-else>
      <div v-if="searching || filtered || notes.length" class="flex flex-wrap items-center gap-2">
        <Input
          v-model="term"
          type="search"
          class="w-full sm:w-72"
          :placeholder="t('notes.searchPlaceholder')"
          :aria-label="t('notes.search')"
        />
        <Select v-model="statusFilter">
          <SelectTrigger size="sm" class="w-44" :aria-label="t('notes.filters.status')"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem :value="ALL">{{ t('notes.filters.every') }}</SelectItem>
            <SelectItem v-for="status in NOTE_STATUSES" :key="status" :value="status">
              {{ t(NOTE_STATUS_LABEL[status]) }}
            </SelectItem>
          </SelectContent>
        </Select>
        <!-- A chip, not a view: unfiled is a narrowing of the same library. -->
        <Button
          size="sm"
          :variant="filedFilter === 'unfiled' ? 'secondary' : 'outline'"
          :aria-pressed="filedFilter === 'unfiled'"
          @click="filedFilter = filedFilter === 'unfiled' ? ALL : 'unfiled'"
        >
          {{ t('notes.filters.unfiled') }}
        </Button>
        <Button v-if="searching" size="sm" variant="ghost" @click="clearSearch">{{ t('notes.searchClear') }}</Button>
      </div>

      <!-- Search replaces the browse list: the two are one surface, not a filter
           stacked on another. -->
      <PageState v-if="searching && searchQuery.isPending.value" state="loading" :rows="3" row-class="h-14" />
      <PageState v-else-if="searching && searchQuery.isError.value" state="error" :error="searchQuery.error.value" />
      <PageState
        v-else-if="searching && !hits.length"
        state="empty"
        :icon="Search"
        :title="t('notes.searchEmptyTitle')"
        :description="t('notes.searchEmpty')"
      >
        <template #actions>
          <Button size="sm" variant="outline" @click="clearSearch">{{ t('notes.searchClear') }}</Button>
        </template>
      </PageState>
      <ul v-else-if="searching" class="divide-y rounded-lg border bg-card">
        <NoteRow v-for="hit in hits" :key="hit.noteId" :note="hit" :snippet="hit.snippet" />
      </ul>

      <PageState v-else-if="browse.isPending.value" state="loading" :rows="4" row-class="h-16" />
      <PageState v-else-if="browse.isError.value" state="error" :error="browse.error.value" />
      <!-- Two empty states, not one: nothing yet is a different answer from
           nothing matching. -->
      <PageState
        v-else-if="!notes.length && filtered"
        state="empty"
        :icon="Search"
        :title="t('notes.filteredEmptyTitle')"
        :description="t('notes.filteredEmpty')"
      >
        <template #actions>
          <Button size="sm" variant="outline" @click="clearFilters">{{ t('notes.clearFilters') }}</Button>
        </template>
      </PageState>
      <PageState
        v-else-if="!notes.length"
        state="empty"
        :icon="NotebookPen"
        :title="t('notes.firstRunTitle')"
        :description="t('notes.firstRun')"
      >
        <!-- The same dialog as the header's button (5.1 left the entry out until
             this task existed, so the first run had nowhere to start). -->
        <template #actions>
          <Button size="sm" @click="creating = true">
            <Plus class="size-4" aria-hidden="true" />
            {{ t('notes.create.cta') }}
          </Button>
        </template>
      </PageState>

      <template v-else>
        <ul class="divide-y rounded-lg border bg-card">
          <NoteRow v-for="note in notes" :key="note.noteId" :note="note" />
        </ul>
        <div v-if="browse.hasNextPage.value" class="flex justify-center">
          <Button variant="outline" size="sm" :disabled="browse.isFetchingNextPage.value" @click="loadMore">
            {{ browse.isFetchingNextPage.value ? t('notes.list.loadingMore') : t('notes.list.loadMore') }}
          </Button>
        </div>
      </template>

      <!-- One dialog, two doors onto it: the header's button and the empty state's. -->
      <NoteCreateDialog v-model:open="creating" />
    </template>
  </PageLayout>
</template>

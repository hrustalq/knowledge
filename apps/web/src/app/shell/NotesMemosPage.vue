<script setup lang="ts">
/**
 * /notes — the merged library (#1596, docs/features/88 and 68): the person's
 * notes and their recordings behind one page header and one tab strip.
 *
 * The two bodies keep their own modules — `NotesLibrary` and `MemoLibrary` are
 * mounted here rather than copied — and this file owns only what the merge
 * adds: the head, the strip and which body is on screen. It lives under `app/`
 * because a module never imports another module (`no-module-to-module`,
 * docs/architecture/11): `/notes`'s record moved out of `modules/notes/routes.ts`,
 * which keeps `/notes/:id`.
 *
 * **Availability is in-page, not a route guard.** Notes are the person's
 * (`me.notesEnabled`, the server's ceiling AND their own switch); recordings
 * are a workspace section (`features.isOn('memos')`). Four outcomes:
 *
 * - both on → two tabs, `notes` the default; `?tab=memos` opens the other and
 *   the default writes no parameter (`usePageTabs`), `replace` keeps Back from
 *   walking the tabs;
 * - one on → that body, no one-tab strip: a strip of one is chrome that offers
 *   nothing;
 * - neither → the notes switch-off explanation, unchanged, with its way out.
 *
 * Only the active body is mounted (`v-if`): the other library's queries then
 * have no observer, so the hidden tab's list is never fetched. The title is
 * the merged one while both are available, and the single section's own name
 * otherwise; the subtitle follows the body on screen.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Plus } from 'lucide-vue-next'
import { Button } from '@knowledge/ui/button'
import { PageLayout, PageTabs, panelId, tabId, usePageTabs, type PageTab } from '@knowledge/ui/layout'
import { useAuthStore, usePersonalOnly } from '@/stores/auth'
import { useFeaturesStore } from '@/stores/features'
import { MemoLibrary } from '@/modules/memos'
import { NotesLibrary } from '@/modules/notes'

const { t } = useI18n()
const auth = useAuthStore()
const personalOnly = usePersonalOnly()
const features = useFeaturesStore()

/** The person's switch, read exactly as `/me` reports it. */
const notesOn = computed(() => auth.me?.notesEnabled === true)
/** The workspace's recordings switch — the same read the rail makes. */
const memosOn = computed(() => !personalOnly.value && features.isOn('memos'))
const both = computed(() => notesOn.value && memosOn.value)

type TabKey = 'notes' | 'memos'

/** What exists to look at: one tab draws no strip, and no tab is the off state. */
const tabs = computed<PageTab<TabKey>[]>(() => {
  const list: PageTab<TabKey>[] = []
  if (notesOn.value) list.push({ key: 'notes', label: t('nav.notes') })
  if (memosOn.value) list.push({ key: 'memos', label: t('nav.memos') })
  return list
})

// `?tab=` is an opening instruction (#941): a link opens either tab, the
// default clears the parameter, and a switch replaces rather than pushes.
const tab = usePageTabs(tabs, notesOn.value ? 'notes' : 'memos')

/** With one body there is nothing to choose: availability decides, not the URL. */
const panel = computed<TabKey>(() => {
  if (both.value) return tab.value
  return notesOn.value ? 'notes' : memosOn.value ? 'memos' : 'notes'
})

const title = computed(() => {
  if (both.value) return t('notes.mergedTitle')
  return memosOn.value ? t('memos.title') : t('notes.title')
})
const subtitle = computed(() => (panel.value === 'memos' ? t('memos.subtitle') : t('notes.subtitle')))

/** The create dialog's open state: the head draws the button, the library the dialog. */
const creating = ref(false)
</script>

<template>
  <PageLayout variant="list" :title="title" :subtitle="subtitle">
    <!-- Only a real choice gets a strip; the one-tab page is the page. -->
    <template v-if="both" #tabs>
      <PageTabs v-model="tab" :tabs="tabs" :label="t('notes.tabsLabel')" />
    </template>

    <!-- The notes entry, only while the notes body is on screen: the switch is
         the person's, and with it off every notes route 404s. -->
    <template v-if="panel === 'notes' && notesOn" #actions>
      <Button size="sm" @click="creating = true">
        <Plus class="size-4" aria-hidden="true" />
        {{ t('notes.create.cta') }}
      </Button>
    </template>

    <!-- One body at a time, so the hidden tab's list has no observer. The
         panel's tab wiring exists only beside a strip: with one tab there is no
         control to point `aria-labelledby` at. -->
    <div
      :id="both ? panelId(panel) : undefined"
      :role="both ? 'tabpanel' : undefined"
      :aria-labelledby="both ? tabId(panel) : undefined"
      class="flex min-w-0 flex-col gap-4"
    >
      <NotesLibrary v-if="panel === 'notes'" v-model:creating="creating" />
      <MemoLibrary v-else />
    </div>
  </PageLayout>
</template>

<script setup lang="ts">
// Settings shell: nested pages (projects / access / activity / …) rendered in
// the content column, with their own nav rail flush against the left edge.
import { useI18n } from 'vue-i18n'
import { computed, nextTick, onMounted, ref, watch, type Component } from 'vue'
import { RouterLink, RouterView, useRoute } from 'vue-router'
import {
  Activity,
  Bell,
  Brain,
  BookMarked,
  BookOpen,
  Braces,
  Download,
  FolderKanban,
  FolderTree,
  Globe,
  LayoutTemplate,
  LockKeyhole,
  MessagesSquare,
  Milestone,
  NotebookPen,
  Plug,
  Settings2,
  ShieldCheck,
  Sparkles,
  ToggleRight,
  GitPullRequestArrow,
  UserRound,
  Workflow,
} from 'lucide-vue-next'
import { PageLayout, PageSubRail } from '@knowledge/ui/layout'
import { usePermission } from '@/stores/permissions'
import { useFeaturesStore } from '@/stores/features'

const { t } = useI18n()

const route = useRoute()
const isWorkspaceAdmin = usePermission('workspace:admin')
const features = useFeaturesStore()

interface SettingsLink { to: string; label: string; icon: Component; hint: string }
const links = computed<SettingsLink[]>(() => [
  { to: '/settings/general', label: t('nav.general'), icon: Settings2, hint: t('settings.generalHint') },
  // Open to every role: the only section that acts on you rather than on the workspace.
  { to: '/settings/profile', label: t('nav.profile'), icon: UserRound, hint: t('settings.profileHint') },
  // The person's own notes switch (#1452): open to every role, no workspace in
  // it — the rail row it turns on is drawn from `/me`.
  { to: '/settings/notes', label: t('nav.notes'), icon: NotebookPen, hint: t('settings.notesHint') },
  { to: '/settings/notifications', label: t('nav.notifications'), icon: Bell, hint: t('settings.notificationsHint') },
  // Open to every role: an export is a reader's act, and this lists your own.
  { to: '/settings/exports', label: t('nav.exports'), icon: Download, hint: t('settings.exportsHint') },
  { to: '/settings/projects', label: t('nav.projects'), icon: FolderKanban, hint: t('settings.projectsHint') },
  { to: '/settings/glossary', label: t('nav.glossary'), icon: BookMarked, hint: t('settings.glossaryHint') },
  { to: '/settings/templates', label: t('nav.templates'), icon: LayoutTemplate, hint: t('settings.templatesHint') },
  // What a new project can start from (#716): the template model, one level up.
  { to: '/settings/blueprints', label: t('nav.blueprints'), icon: FolderTree, hint: t('settings.blueprintsHint') },
  // Named points on the knowledge base's timeline (#81): every role reads them.
  { to: '/settings/releases', label: t('nav.releases'), icon: Milestone, hint: t('settings.releasesHint') },

  { to: '/settings/publishing', label: t('nav.publishing'), icon: Globe, hint: t('settings.publishingHint') },
  { to: '/settings/api', label: t('nav.apiReference'), icon: Braces, hint: t('settings.apiReferenceHint') },
  // Members, roles, groups and requests under one row. Platform accounts are the
  // admin console's (#1239); the page links a platform admin there.
  { to: '/settings/access', label: t('nav.access'), icon: ShieldCheck, hint: t('settings.accessHint') },
  { to: '/settings/activity', label: t('nav.activity'), icon: Activity, hint: t('settings.activityHint') },
  // Connect AI is a section in here (issue #182): open to every role, so this
  // row is too, though the assistant's own sections are admin-gated.
  { to: '/settings/ai', label: t('nav.ai'), icon: Sparkles, hint: t('settings.aiHint') },
  // Gone with the section when the workspace switched it off (#604).
  ...(features.isOn('workflows')
    ? [{ to: '/settings/workflows', label: t('nav.workflows'), icon: Workflow, hint: t('settings.workflowsHint') }]
    : []),
  { to: '/settings/connectors', label: t('nav.connectors'), icon: Plug, hint: t('settings.connectorsHint') },
  // Gone only with the server's ceiling (#994): an admin who switched the
  // section off comes back through this row to switch it on.
  ...(!features.unavailable.includes('memory')
    ? [{ to: '/settings/memory', label: t('nav.memory'), icon: Brain, hint: t('settings.memoryHint') }]
    : []),
  // Admin-only, so hidden from everyone else: unlike the rows above, the page
  // has nothing to show a member who cannot manage it.
  ...(isWorkspaceAdmin.value
    ? [
        { to: '/settings/chat', label: t('nav.chatBots'), icon: MessagesSquare, hint: t('settings.chatBotsHint') },
        { to: '/settings/security', label: t('nav.security'), icon: LockKeyhole, hint: t('settings.securityHint') },
        { to: '/settings/features', label: t('nav.features'), icon: ToggleRight, hint: t('settings.featuresHint') },
        { to: '/settings/editing', label: t('nav.editing'), icon: GitPullRequestArrow, hint: t('settings.editingHint') },
      ]
    : []),
  // Last, and open to every role: it is the section you go to when one of the
  // others did not explain itself.
  { to: '/settings/docs', label: t('nav.docs'), icon: BookOpen, hint: t('settings.docsHint') },
])

// A segment match, not a prefix: /settings/connect was a prefix of
// /settings/connectors, and both rows lit up at once.
function isActive(to: string): boolean {
  return route.path === to || route.path.startsWith(`${to}/`)
}

// In the phone strip the current section can sit well off-screen (#1045): centre
// it on load and on each navigation. A no-op at `lg`, where the list does not
// scroll sideways. `.router-link-active` rather than `aria-current`, which
// RouterLink sets only on an exact match, so a nested page would find nothing.
const strip = ref<HTMLElement | null>(null)
async function revealCurrent() {
  await nextTick()
  const el = strip.value
  const link = el?.querySelector<HTMLElement>('.router-link-active')
  if (!el || !link || el.scrollWidth <= el.clientWidth) return
  el.scrollLeft = link.offsetLeft - (el.clientWidth - link.offsetWidth) / 2
}
onMounted(revealCurrent)
watch(() => route.path, revealCurrent)
</script>

<template>
  <!--
    A shell, not a page: the bleed, the flush nav column and the padded content
    column are the layout's business now. It hosts child routes rather than
    content of its own — each section knows whether it is a form or a table.

    Pane 2: moving between settings sections replaces the content column and
    nothing else. The nav beside it is the same nav afterwards, so it must not
    travel — which is exactly what naming the pane instead of <main> buys. The
    attribute reaches the column through PageLayout's attribute forwarding.
  -->
  <PageLayout variant="list" data-kn-pane="2">
    <template #sub-rail>
      <PageSubRail :label="t('nav.settings')" permanent>
        <ul ref="strip" class="flex gap-1 overflow-x-auto px-2 py-2 max-lg:relative max-lg:kn-scroll-strip lg:block lg:space-y-px lg:overflow-visible lg:p-0">
          <li v-for="l in links" :key="l.to">
            <RouterLink
              :to="l.to"
              class="flex items-center gap-2.5 px-3 py-2 text-sm transition-colors lg:rounded-none"
              :class="isActive(l.to)
                ? 'bg-primary/10 font-medium text-primary'
                : 'text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-foreground'"
            >
              <component :is="l.icon" class="size-4 shrink-0" />
              <span class="min-w-0">
                <span class="block truncate">{{ l.label }}</span>
                <span class="hidden truncate text-caption text-muted-foreground lg:block">{{ l.hint }}</span>
              </span>
            </RouterLink>
          </li>
        </ul>
      </PageSubRail>
    </template>

    <RouterView />
  </PageLayout>
</template>

/**
 * The settings sections, as data (#1602): the settings rail draws them and the
 * ⌘P quick navigator offers the same rows as destinations, filtered once here
 * rather than twice in two surfaces.
 *
 * A section behind a switched-off feature or a workspace-admin grant is absent,
 * never disabled — the same rule the rail has always applied. The caller passes
 * the live feature store and whether the person administers the workspace, so
 * this module stays store-free and can be read as a list.
 */
import type { Component } from 'vue'
import type { WorkspaceFeature } from '@knowledge/contracts'
import {
  Activity,
  Bell,
  Brain,
  BookMarked,
  BookOpen,
  Braces,
  ClipboardList,
  Download,
  FolderKanban,
  FolderTree,
  GitPullRequestArrow,
  Globe,
  LayoutTemplate,
  LockKeyhole,
  MessagesSquare,
  Milestone,
  Plug,
  Settings2,
  ShieldCheck,
  Sparkles,
  ToggleRight,
  UserRound,
  Workflow,
} from 'lucide-vue-next'

export interface SettingsLink {
  to: string
  label: string
  icon: Component
  hint: string
}

/** What a section decides itself from: the feature switches and the caller's role. */
export interface SettingsLinkContext {
  workspaceAdmin: boolean
  localAdmin: boolean
  features: {
    isOn(feature: WorkspaceFeature): boolean
    unavailable: WorkspaceFeature[]
  }
}

/** `t` as the rail and the palette hold it; only plain keys are used here. */
type Translate = (key: string) => string

/**
 * Every settings row this caller may open, in rail order.
 *
 * The order is the rail's own: the sections a member reaches first, then the
 * publishing surface, then access, then the admin-only rows, and Docs last
 * because it is where you go when one of the others did not explain itself.
 */
export function settingsLinks(t: Translate, { workspaceAdmin, localAdmin, features }: SettingsLinkContext): SettingsLink[] {
  // Onboarding requires a session and an explicit admin membership, even for platform admins.
  const onboarding: SettingsLink[] = []
  if (localAdmin) {
    onboarding.push({ to: '/settings/onboarding', label: t('workspaceOnboarding.title'), icon: ClipboardList, hint: t('workspaceOnboarding.hint') })
  }
  return [
    { to: '/settings/general', label: t('nav.general'), icon: Settings2, hint: t('settings.generalHint') },
    // Open to every role: the only section that acts on you rather than on the workspace.
    { to: '/settings/profile', label: t('nav.profile'), icon: UserRound, hint: t('settings.profileHint') },
    // The person's notes switch left this rail with its page (#1594): it lives
    // in /settings/features below, and the rail row it turns on is drawn from
    // `/me`. The old /settings/notes URL is a redirect, not a destination.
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
    // Open to every member: the page carries the person's own notes switch
    // (#1594) above its admin gate. One consequence is intended — the ⌘P
    // palette gains this row for members too, since both surfaces read this
    // one list.
    { to: '/settings/features', label: t('nav.features'), icon: ToggleRight, hint: t('settings.featuresHint') },
    // Admin-only, so hidden from everyone else: unlike the rows above, the page
    // has nothing to show a member who cannot manage it.
    ...onboarding,
    ...(workspaceAdmin
      ? [
          { to: '/settings/chat', label: t('nav.chatBots'), icon: MessagesSquare, hint: t('settings.chatBotsHint') },
          { to: '/settings/security', label: t('nav.security'), icon: LockKeyhole, hint: t('settings.securityHint') },
          { to: '/settings/editing', label: t('nav.editing'), icon: GitPullRequestArrow, hint: t('settings.editingHint') },
        ]
      : []),
    // Last, and open to every role: it is the section you go to when one of the
    // others did not explain itself.
    { to: '/settings/docs', label: t('nav.docs'), icon: BookOpen, hint: t('settings.docsHint') },
  ]
}

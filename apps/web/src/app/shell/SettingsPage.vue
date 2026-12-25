<script setup lang="ts">
// Settings shell: nested pages (projects / access / activity / …) rendered in
// the content column, with their own nav rail flush against the left edge.
import { memberPath } from '@/shared/route-scope'
import { useI18n } from 'vue-i18n'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { RouterLink, RouterView, useRoute } from 'vue-router'
import { PageLayout, PageSubRail } from '@knowledge/ui/layout'
import { usePermission } from '@/stores/permissions'
import { useFeaturesStore } from '@/stores/features'
import { settingsLinks } from './settings-links'

const { t } = useI18n()

const route = useRoute()
const isWorkspaceAdmin = usePermission('workspace:admin')
const features = useFeaturesStore()

// The rows live in settings-links.ts (#1602): the ⌘P quick navigator offers
// the same sections as destinations, so feature and role filtering happens
// once there rather than twice in two surfaces.
const links = computed(() => settingsLinks(t, { workspaceAdmin: isWorkspaceAdmin.value, features }))

// A segment match, not a prefix: /settings/connect was a prefix of
// /settings/connectors, and both rows lit up at once.
function isActive(to: string): boolean {
  return memberPath(route.path) === to || memberPath(route.path).startsWith(`${to}/`)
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
watch(() => memberPath(route.path), revealCurrent)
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

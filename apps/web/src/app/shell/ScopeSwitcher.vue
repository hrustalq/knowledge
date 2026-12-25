<script setup lang="ts">
/**
 * Workspace switcher — the tenant boundary, and the one scope a rail cannot
 * navigate into, because crossing it reloads the app.
 *
 * The project used to sit here as a second dropdown. It moved down into the
 * navigation stack, where picking a project and seeing what is in it are the
 * same gesture instead of two controls doing one job a few pixels apart.
 *
 * Quiet at rest — the value *is* the control — opening into a command-menu
 * popover with a pinned create action. Monograms live in the list, not on the
 * trigger: on the trigger a second coloured tile competes with the brand mark
 * 12px above it, while in the list they do real work telling several
 * workspaces apart at a glance.
 */
import { useRouteScope } from '@/shared/route-scope'
import { useI18n } from 'vue-i18n'
import { computed, onMounted } from 'vue'
import { ChevronsUpDown } from 'lucide-vue-next'
import { useAuthStore } from '@/stores/auth'
import { useWorkspacesStore } from '@/stores/workspaces'
import { avatarColor } from '@/core/avatar'
import { initialsOf } from '@/core/monogram'
import { Combobox, type ComboboxOption } from '@knowledge/ui/combobox'

const { t } = useI18n()

// The dialog itself lives in the sidebar, which is the only place that can
// serve both the workspace row here and the project roster below it.
const emit = defineEmits<{ create: [kind: 'workspace' | 'project', name: string] }>()

const auth = useAuthStore()
const workspaces = useWorkspacesStore()

const routeScope = useRouteScope()

onMounted(() => {
  workspaces.ensureLoaded()
})

const workspaceOptions = computed<ComboboxOption[]>(() =>
  workspaces.items.map((w) => ({
    value: w.workspaceId,
    label: w.name,
    meta: `${w.memberCount} ${w.memberCount === 1 ? 'member' : 'members'}`,
  })),
)

const activeWorkspaceName = computed(
  () => workspaces.items.find((w) => w.workspaceId === routeScope.workspaceId)?.name ?? t('nav.workspace'),
)

/**
 * Offered only where the API would take it (#1142): signup open, or a platform
 * admin, and no key pinned to one workspace. The creator becomes its admin.
 */
const canCreateWorkspace = computed(() => auth.me?.canCreateWorkspace === true)
const showWorkspaceRow = computed(() => workspaces.items.length > 0 || (workspaces.loaded && canCreateWorkspace.value))
</script>

<template>
  <div v-if="showWorkspaceRow" class="mt-3 px-2">
    <div class="bg-sidebar-accent/60 rounded-lg p-1">
      <Combobox
        :model-value="routeScope.workspaceId"
        :label="t('nav.workspaces')"
        :options="workspaceOptions"
        :create-label="canCreateWorkspace ? t('nav.newWorkspace') : undefined"
        @update:model-value="workspaces.switchWorkspace($event)"
        @create="emit('create', 'workspace', $event)"
      >
        <template #trigger="{ open }">
          <span
            class="hover:bg-sidebar-accent group-focus-visible/trigger:ring-ring flex h-8 items-center gap-1.5 rounded-md px-2 transition-colors group-focus-visible/trigger:ring-3"
            :class="open ? 'bg-sidebar-accent' : ''"
          >
            <span class="min-w-0 flex-1 truncate text-ui font-medium">
              {{ activeWorkspaceName }}
            </span>
            <ChevronsUpDown class="text-muted-foreground size-3.5 shrink-0" />
          </span>
        </template>

        <template #option="{ option }">
          <span
            class="grid size-5 shrink-0 place-items-center rounded-[6px] text-micro font-semibold text-white"
            :style="{ backgroundColor: avatarColor(option.value) }"
            aria-hidden="true"
          >{{ initialsOf(option.label) }}</span>
          <span class="min-w-0 flex-1 truncate">{{ option.label }}</span>
        </template>
      </Combobox>

    </div>
  </div>
</template>

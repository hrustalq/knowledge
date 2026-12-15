<script setup lang="ts">
// One project's settings, rendered beside the project rail. Deleting needs
// `admin`, editing `editor` — hidden here, enforced by the API.
import { useI18n } from 'vue-i18n'
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { toast } from 'vue-sonner'
import { BookmarkPlus, Lock, LockOpen } from 'lucide-vue-next'
import { SUPPORTED_LOCALES, type DeleteProjectResponse, type Locale } from '@knowledge/contracts'
import { blankToNull } from '@knowledge/utils/blank-to-null'
import { api } from '@/shared/api/queries'
import { relativeTime } from '@/shared/api/api'
import { usePermission } from '@/stores/permissions'
import { useProjectsStore } from '@/stores/projects'
import { useDocumentsStore } from '@/stores/documents'
import { Badge } from '@knowledge/ui/badge'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { AvatarPicker } from '@/entities/person'
import { EMOJI_CHOICES } from '@/modules/projects/model/avatar'
import DeleteProjectDialog from '@/modules/projects/components/DeleteProjectDialog.vue'
import ProjectAvatar from '@/modules/projects/components/ProjectAvatar.vue'
import SaveBlueprintDialog from '@/modules/projects/components/SaveBlueprintDialog.vue'
import { PageAccessDialog } from '@/entities/access'
import { RequestAccessCard } from '@/entities/access'
import { isRestrictedRefusal } from '@/shared/api/errors'

const { t, locale } = useI18n()
const lang = computed<Locale>(() => (SUPPORTED_LOCALES.includes(locale.value as Locale) ? (locale.value as Locale) : 'en'))

const emit = defineEmits<{ changed: [] }>()

const isWorkspaceAdmin = usePermission('workspace:admin')
const store = useProjectsStore()
const route = useRoute()
const router = useRouter()

const project = computed(() => store.items.find((p) => p.projectId === route.params.id) ?? null)
// What the caller may do with this project (#1298), from its detail read: its own level, not the workspace role.
const projectId = () => (typeof route.params.id === 'string' ? route.params.id : '')
const mayEdit = usePermission('project:edit', projectId)
const mayDelete = usePermission('project:delete', projectId)
const name = ref('')
const description = ref('')
const saving = ref(false)

/**
 * A project missing from the roster is either gone or restricted (#76): the
 * roster lists only what the caller may open. Asked once, so a member who was
 * refused gets the request card instead of "not found".
 */
const restrictedRefusal = ref(false)
watch(
  () => [route.params.id, store.loaded, project.value] as const,
  async ([id, loaded, found]) => {
    restrictedRefusal.value = false
    // The bare roster (`:id?`) hands us '' — nothing is selected.
    if (typeof id !== 'string' || !id || !loaded || found) return
    try {
      await api.get('/v1/projects/{id}', { path: { id } })
    } catch (e) {
      if (route.params.id === id) restrictedRefusal.value = isRestrictedRefusal(e)
    }
  },
  { immediate: true },
)

// Re-seed the form whenever the selection (or a reload) changes it.
watch(
  project,
  (p) => {
    name.value = p?.name ?? ''
    description.value = p?.description ?? ''
  },
  { immediate: true },
)

const dirty = computed(
  () =>
    project.value !== null &&
    (name.value.trim() !== project.value.name ||
      description.value.trim() !== (project.value.description ?? '')),
)

async function save() {
  if (!project.value || !name.value.trim()) return
  saving.value = true
  try {
    await api.patch('/v1/projects/{id}', {
      path: { id: project.value.projectId },
      body: { name: name.value.trim(), description: blankToNull(description.value) },
    })
    toast.success(t('project.updated'))
    emit('changed')
  } catch (e) {
    toast.error((e as Error).message)
  } finally {
    saving.value = false
  }
}


async function setEmoji(emoji: string | null) {
  const p = project.value
  if (!p) return
  try {
    await api.patch('/v1/projects/{id}', { path: { id: p.projectId }, body: { avatarEmoji: emoji } })
    emit('changed')
  } catch (e) {
    toast.error((e as Error).message)
  }
}

const confirmDelete = ref(false)
/** "Save structure as blueprint" (#716): derive from this project, keep it for the workspace. Admin, as the route is. */
const saveBlueprintOpen = ref(false)

/**
 * "Access" (#76): who may open the project and every page in it. Any reader
 * can look; a manager edits. A saved change moves the lock on the project and
 * on every row of the page tree, so both are re-read.
 */
const accessOpen = ref(false)
const documents = useDocumentsStore()
function onAccessSaved() {
  emit('changed')
  void documents.invalidate()
}

/** Candidate destinations: every project in the workspace except this one. */
const siblings = computed(() =>
  store.items.filter((p) => p.projectId !== project.value?.projectId),
)

/**
 * Deleting moved the contents somewhere; the app has to end up somewhere valid
 * too. If the project just removed was the active one, the `kn_proj` cookie now
 * points at an id that no longer resolves, so the scope follows the contents to
 * where they went (or to whatever the roster falls back to).
 */
async function onDeleted(result: DeleteProjectResponse) {
  const p = project.value
  const name = p?.name ?? ''
  toast.success(
    result.movedTo
      ? t('project.deletedMoved', {
          name,
          target: store.items.find((s) => s.projectId === result.movedTo)?.name ?? '',
        })
      : result.mode === 'cascade'
        ? t('project.deletedCascade', { name, n: result.destroyed?.documents ?? 0 })
        : t('project.deleted', { name }),
  )
  const wasActive = p?.projectId === store.activeId
  emit('changed')
  // Re-resolves a stale active id against the new roster on its own, which is
  // what covers a cascade — there is nowhere for the scope to follow.
  await store.fetchList({ fresh: true })
  if (wasActive && result.movedTo) await store.switchProject(result.movedTo)
  void router.push('/settings/projects')
}
</script>

<template>
  <div v-if="!route.params.id" class="space-y-2">
    <h1 class="font-display text-2xl font-bold tracking-tight">{{ t('nav.projects') }}</h1>
    <p class="text-sm text-muted-foreground">
      {{ t('project.rosterHint') }}
    </p>
  </div>

  <RequestAccessCard
    v-else-if="!project && restrictedRefusal"
    resource-type="project"
    :resource-id="route.params.id as string"
  />

  <p v-else-if="!project" class="text-sm text-muted-foreground">
    {{ store.loaded ? t('project.notFound') : t('common.loading') }}
  </p>

  <div v-else class="space-y-6">
    <header class="flex items-start gap-3">
      <ProjectAvatar
        :project-id="project.projectId"
        :name="project.name"
        :avatar-url="project.avatarUrl"
        :avatar-emoji="project.avatarEmoji"
        :avatar-color="project.avatarColor"
        size="md"
      />
      <div class="min-w-0 flex-1 space-y-2">
        <div class="flex flex-wrap items-center gap-2">
          <!-- Wraps on a phone so two projects named alike stay tellable apart (#1072). -->
          <h1 class="font-display min-w-0 break-words text-2xl font-bold tracking-tight sm:truncate">{{ project.name }}</h1>
          <span
            v-if="project.restricted"
            class="text-muted-foreground grid place-items-center"
            role="img"
            :aria-label="t('access.restrictedProject')"
            :title="t('access.restrictedProject')"
          >
            <Lock class="size-4" aria-hidden="true" />
          </span>
          <!-- The read side of the same project. This page is the form; the
               overview is where you go to find out what is in it. -->
          <RouterLink
            :to="`/projects/${project.projectId}`"
            class="text-primary text-xs hover:underline"
          >
            {{ t('project.openOverview') }}
          </RouterLink>
          <RouterLink
            :to="`/settings/projects/${project.projectId}/site`"
            class="text-primary text-xs hover:underline"
          >
            {{ t('site.title') }}
          </RouterLink>
          <RouterLink
            :to="`/settings/projects/${project.projectId}/policies`"
            class="text-primary text-xs hover:underline"
          >
            {{ t('projectSettings.title') }}
          </RouterLink>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <Badge v-if="project.projectId === store.activeId" variant="secondary">{{ t('project.active') }}</Badge>
          <Badge variant="outline">{{ t('people.pages', project.documentCount) }}</Badge>
          <span class="text-xs text-muted-foreground">
            {{ t('project.createdAt', { when: relativeTime(project.createdAt) }) }}
          </span>
        </div>
      </div>
    </header>

    <div class="space-y-3">
      <label class="block space-y-1">
        <span class="text-xs font-medium text-muted-foreground">{{ t('project.name') }}</span>
        <Input v-model="name" :disabled="!mayEdit" :placeholder="t('project.name')" />
      </label>
      <label class="block space-y-1">
        <span class="text-xs font-medium text-muted-foreground">{{ t('project.description') }}</span>
        <Input v-model="description" :disabled="!mayEdit" :placeholder="t('project.optional')" />
      </label>

      <!-- The face. Separate from the name/description Save because an upload
           has already happened by the time it returns, and an emoji is one
           click — pairing either with a Save button would claim otherwise. -->
      <div v-if="mayEdit" class="space-y-2 border-t pt-3">
        <span class="text-xs font-medium text-muted-foreground">{{ t('project.appearance') }}</span>
        <p class="text-xs text-muted-foreground">{{ t('avatar.projectHint') }}</p>
        <AvatarPicker
          :base="`/v1/projects/${project.projectId}`"
          :has-image="project.avatarUrl !== null"
          @changed="emit('changed')"
        />
        <div class="flex flex-wrap items-center gap-1.5">
          <button
            v-for="choice in EMOJI_CHOICES"
            :key="choice"
            type="button"
            class="grid size-8 place-items-center rounded-md border text-base transition-colors hover:bg-muted"
            :class="project.avatarEmoji === choice ? 'border-primary bg-muted' : 'border-transparent'"
            :title="choice"
            @click="setEmoji(choice)"
          >
            {{ choice }}
          </button>
          <Button
            v-if="project.avatarEmoji"
            variant="ghost"
            size="sm"
            class="text-muted-foreground"
            @click="setEmoji(null)"
          >
            {{ t('avatar.emojiClear') }}
          </Button>
        </div>
      </div>
      <div class="flex flex-wrap gap-2 pt-1">
        <Button v-if="mayEdit" :disabled="!dirty || saving || !name.trim()" @click="save">
          {{ saving ? t('project.saving') : t('common.save') }}
        </Button>
        <Button
          v-if="project.projectId !== store.activeId"
          variant="outline"
          @click="store.switchProject(project.projectId)"
        >
          {{ t('project.setAsActive') }}
        </Button>
        <Button variant="outline" @click="accessOpen = true">
          <Lock v-if="project.restricted" class="size-3.5" aria-hidden="true" />
          <LockOpen v-else class="size-3.5" aria-hidden="true" />
          {{ t('access.action') }}
        </Button>
        <Button v-if="isWorkspaceAdmin && project.documentCount" variant="outline" @click="saveBlueprintOpen = true">
          <BookmarkPlus class="size-3.5" aria-hidden="true" />
          {{ t('blueprints.save.fromProject') }}
        </Button>
        <Button
          v-if="mayDelete"
          variant="ghost"
          class="ml-auto text-destructive"
          @click="confirmDelete = true"
        >
          {{ t('common.delete') }}
        </Button>
      </div>
    </div>

    <PageAccessDialog
      v-model:open="accessOpen"
      resource-type="project"
      :resource-id="project.projectId"
      :title="project.name"
      @saved="onAccessSaved"
    />
    <SaveBlueprintDialog
      v-if="isWorkspaceAdmin"
      v-model:open="saveBlueprintOpen"
      :project-id="project.projectId"
      :locale="lang"
    />
    <DeleteProjectDialog
      v-if="mayDelete"
      v-model:open="confirmDelete"
      :project="project"
      :siblings="siblings"
      @deleted="onDeleted"
    />
  </div>
</template>

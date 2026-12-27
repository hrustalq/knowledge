<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import { useQueryClient } from '@tanstack/vue-query'
import { useI18n } from 'vue-i18n'
import { useEventListener } from '@vueuse/core'
import { ArrowLeft } from 'lucide-vue-next'
import { blueprintText, isMethodology, type Locale } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { api, fetchApi, isApiRequestError } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { scopedPath, useRouteScope } from '@/shared/route-scope'
import { usePermission } from '@/stores/permissions'
import { useProjectsStore } from '@/stores/projects'
import { useWorkspacesStore } from '@/stores/workspaces'
import BlueprintTreePreview from '../components/BlueprintTreePreview.vue'
import { countPages } from '../model/blueprint-tree'
import { projectStarts, suggestStart, type ProjectStart, type WorkingStyle } from '../model/project-method'
import { createProject } from '../model/scopes'

const { t, locale } = useI18n()
const language = computed(() => locale.value as Locale)
const route = useRoute()
const router = useRouter()
const projects = useProjectsStore()
const { workspaceId, workspaceSlug } = useRouteScope()
const workspace = useWorkspacesStore().items.find(w => w.workspaceId === workspaceId)
// Read and refresh the same permission query, even if the router's
// first request failed and the workspace store has no grants yet.
const queryClient = useQueryClient()
const canContribute = usePermission('workspace:contribute', workspaceId)
const admin = usePermission('workspace:admin', workspaceId)
const name = ref(typeof route.query.name === 'string' ? route.query.name : '')
const style = ref<WorkingStyle>()
const selectedKey = ref<string>()
const busy = ref(false)
const creating = ref(false)
const error = ref('')
const outcome = shallowRef<{ projectId: string; kind: ProjectStart['kind'] } | 'unknown'>()
const recovery = ref<HTMLElement>()
watch(recovery, message => message?.focus(), { flush: 'post' })
let left = false
onBeforeRouteLeave(() => { left = true })
onBeforeUnmount(() => { left = true })

async function readOptions() {
  const path = { id: workspaceId }
  const query = { workspaceId }
  const [availability, advice, { profile }, { blueprints }, grants] = await Promise.all([
    api.get('/v1/me/personalization/workspaces/{id}/capabilities', { path }),
    api.get('/v1/me/personalization/workspaces/{id}/recommendations', { path }),
    api.get('/v1/me/personalization'),
    api.get('/v1/blueprints', { query }),
    fetchApi(queryClient, '/v1/me/permissions', { query }, { fresh: true }),
  ])
  if (!grants['workspace:contribute'] || availability.workspaceId !== workspaceId || advice.workspaceId !== workspaceId) return null
  return { capabilities: availability.capabilities, advice, preferred: profile.preferredMethodology, blueprints, admin: grants['workspace:admin'] }
}

const data = shallowRef<Awaited<ReturnType<typeof readOptions>>>()
const choices = computed(() => {
  const d = data.value
  if (!d || !canContribute.value) return []
  return projectStarts(d.capabilities, d.blueprints, admin.value && d.admin, d.advice.blocked)
})
const suggested = computed(() => {
  const d = data.value
  if (d) return suggestStart(choices.value, style.value, d.capabilities, d.advice, d.preferred)
})
const selected = computed(() => choices.value.find(c => c.key === selectedKey.value))

function changeStyle(next: WorkingStyle) {
  style.value = next
  choose(suggested.value?.choice?.key)
}

function choose(key?: string) {
  selectedKey.value = key
  error.value = ''
}

const blueprint = computed(() => selected.value?.kind === 'blueprint' ? selected.value.entry.blueprint : undefined)
const pages = computed(() => countPages(blueprint.value?.tree ?? []))
const styles: WorkingStyle[] = ['discovery', 'construction', 'custom', 'freeform', 'import']

function label(choice: ProjectStart) {
  if (choice.kind !== 'blueprint') return t(`projectMethod.names.${choice.kind}`)
  const title = blueprintText(choice.entry.blueprint.name, language.value)
  return choice.entry.builtIn ? title : t('projectMethod.custom', { title })
}

async function create(choice: ProjectStart) {
  const trimmed = name.value.trim()
  if (choice.kind !== 'blueprint') return createProject(workspaceId, trimmed)
  const { project } = await api.post('/v1/projects/scaffold', {
    body: {
      workspaceId, name: trimmed, locale: language.value,
      blueprintKey: choice.entry.key, reviewedBlueprint: choice.entry.blueprint,
    },
  })
  return project
}

// Keep the reviewed selection through a refresh. A lost grant, removed choice
// or new blueprint version must never submit a replacement on the same click.
async function refreshedChoice() {
  const reviewed = selected.value
  const reviewedLanguage = language.value
  data.value = await readOptions()
  if (left || !choices.value.length) return
  if (!selectedKey.value) choose(suggested.value?.choice?.key)
  const current = selected.value
  // Built-ins served from code have version zero even across deployments.
  if (!current || reviewedLanguage !== language.value || (reviewed && JSON.stringify(reviewed) !== JSON.stringify(current))) {
    error.value = t('projectMethod.changed')
    return
  }
  return current
}

async function submit(choice: ProjectStart) {
  creating.value = true
  try {
    const project = await create(choice)
    if (project?.projectId) {
      outcome.value = { projectId: project.projectId, kind: choice.kind }
      return
    }
  } catch (e) {
    // Only a definite refusal makes it safe to offer creation again.
    if (isApiRequestError(e) && e.status >= 400 && e.status < 500 && e.status !== 408) throw e
  } finally {
    creating.value = false
  }
  outcome.value = 'unknown'
}

async function openProject() {
  const result = outcome.value
  if (busy.value || left || !result || result === 'unknown') return
  busy.value = true
  try {
    // The route guard resolves slugs from this roster. A stale successful
    // response can still be missing the new project, or show an old slug.
    await projects.fetchList({ fresh: true })
    if (left) return
    const project = projects.items.find(p => p.projectId === result.projectId)
    if (!project) return
    const destination = { freeform: '/create', import: '/import', blank: '/', blueprint: '/' }[result.kind]
    const path = scopedPath(workspaceSlug, project.slug, destination)
    const query = destination === '/' ? {} : { project: project.projectId }
    const failure = await router.replace({ path, query })
    if (failure) left = false
  } catch {
    // Preserve the successful POST. Recovery only retries this read and route.
    left = false
  } finally {
    busy.value = false
  }
}

async function check(confirm = false) {
  if (busy.value || left || outcome.value) return
  if (confirm && (!selected.value || !name.value.trim())) return
  busy.value = true
  error.value = ''
  try {
    const current = await refreshedChoice()
    if (!confirm || !current || left) return
    await submit(current)
  } catch (e) {
    data.value = null
    if (isApiRequestError(e) && e.status === 409 && e.details?.reason === 'blueprint-changed') {
      error.value = t('projectMethod.changed')
    } else if (isApiRequestError(e) && e.status === 403) error.value = t('nav.noProjectPermission')
    else error.value = errorMessage(e, t)
  } finally {
    busy.value = false
  }
  if (outcome.value) await openProject()
}

onMounted(() => check())
useEventListener('focus', () => check())
</script>

<template>
  <div class="mx-auto w-full max-w-5xl space-y-6 text-sm [overflow-wrap:anywhere]">
    <header class="space-y-2">
      <RouterLink v-if="!creating && !outcome" class="inline-flex items-center gap-1.5 rounded-sm text-muted-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring" to="/projects/new">
        <ArrowLeft class="size-4" aria-hidden="true" /> {{ t('scaffold.title') }}
      </RouterLink>
      <h1 class="text-xl font-semibold">{{ t('projectMethod.title') }}</h1>
      <p class="text-muted-foreground">{{ t('projectMethod.intro', { workspace: workspace?.name ?? workspaceSlug }) }}</p>
    </header>
    <div v-if="outcome" class="space-y-4">
      <p v-if="busy" role="status">{{ t('common.loading') }}</p>
      <template v-else>
        <p ref="recovery" role="alert" tabindex="-1" class="rounded-sm text-destructive focus-visible:outline-2 focus-visible:outline-ring">
          {{ t(outcome === 'unknown' ? 'projectMethod.unconfirmed' : 'projectMethod.cannotOpen', { name: name.trim() }) }}
        </p>
        <Button v-if="outcome === 'unknown'" as-child variant="outline">
          <a :href="scopedPath(workspaceSlug, null, '/settings/projects')">{{ t('projectMethod.checkProjects') }}</a>
        </Button>
        <Button v-else variant="outline" @click="openProject">{{ t('common.retry') }}</Button>
      </template>
    </div>
    <template v-else>
      <p v-if="data === undefined || (!data && busy)" role="status">{{ t('common.loading') }}</p>
      <div v-if="choices.length" class="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,21rem)_minmax(0,1fr)]">
        <section class="min-w-0 space-y-5">
          <fieldset :disabled="busy" class="min-w-0">
            <legend class="mb-2 font-medium">{{ t('projectMethod.style') }}</legend>
            <label v-for="item in styles" :key="item" class="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 hover:bg-accent has-checked:bg-primary/5">
              <input type="radio" :checked="style === item" name="style" class="size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                :value="item" @change="changeStyle(item)" />
              {{ t(`projectMethod.styles.${item}`) }}
            </label>
          </fieldset>
          <div class="space-y-1 border-l-2 border-primary pl-3" role="status">
            <template v-if="suggested?.choice">
              <p class="font-semibold">{{ t('projectMethod.suggested', { title: label(suggested.choice) }) }}</p>
              <p class="text-muted-foreground">{{ t(`projectMethod.reason.${suggested.reason}`) }}</p>
            </template>
          </div>
          <label class="block space-y-1.5 font-medium">
            <span>{{ t('projectMethod.choose') }}</span>
            <select class="block min-h-11 w-full min-w-0 rounded-md border bg-background px-2 font-normal focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              :disabled="busy" :value="selected?.key ?? ''" @change="choose(($event.target as HTMLSelectElement).value)">
              <option v-if="!selected" value="" disabled>{{ t('projectMethod.choose') }}</option>
              <option v-for="choice in choices" :key="choice.key" :value="choice.key">{{ label(choice) }}</option>
            </select>
          </label>
        </section>
        <section v-if="selected" aria-labelledby="method-preview" class="min-w-0 space-y-3 border-t pt-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-6">
          <h2 id="method-preview" class="text-base font-semibold" aria-live="polite">
            {{ t('projectMethod.preview', { title: label(selected) }) }}
          </h2>
          <template v-if="blueprint">
            <p v-if="blueprint.description">{{ blueprintText(blueprint.description, language) }}</p>
            <p class="text-muted-foreground">{{ t(isMethodology(blueprint) ? 'projectMethod.linked' : 'projectMethod.copied') }}</p>
            <h3 class="font-medium">{{ t('scaffold.create.summaryPages', { count: pages }, pages) }}</h3>
            <BlueprintTreePreview :tree="blueprint.tree" :locale="language" wrap />
          </template>
          <p v-else>{{ t(`projectMethod.effects.${selected.kind}`) }}</p>
          <p class="text-muted-foreground">{{ t('projectMethod.audience') }}</p>
        </section>
      </div>
      <div v-if="error || (data !== undefined && !choices.length && !busy)" ref="recovery" role="alert" tabindex="-1"
        class="flex flex-wrap items-center gap-3 rounded-sm focus-visible:outline-2 focus-visible:outline-ring">
        <p class="text-destructive">{{ error || t('nav.noProjectPermission') }}</p>
        <Button v-if="!choices.length" variant="outline" :disabled="busy" @click="check()">{{ t('common.retry') }}</Button>
      </div>
      <div class="space-y-4 border-t pt-5">
        <div v-if="selected" class="flex flex-col gap-3 sm:flex-row sm:items-end">
          <label class="flex min-w-0 flex-1 flex-col gap-1.5 font-medium">
            {{ t('nav.projectName') }}
            <Input v-model="name" maxlength="120" autocomplete="off" :disabled="busy" />
          </label>
          <Button :disabled="busy || !name.trim()" @click="check(true)">
            {{ busy ? t('common.loading') : t('scaffold.create.submitPages', { count: pages }, pages) }}
          </Button>
        </div>
        <div v-if="!creating" class="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Button as-child variant="outline"><RouterLink to="/documents">{{ t('projectMethod.skip') }}</RouterLink></Button>
          <p class="text-muted-foreground">{{ t('projectMethod.skipHint') }}</p>
        </div>
      </div>
    </template>
  </div>
</template>

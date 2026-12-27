<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { RouterLink, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import type { CreateWorkspaceResponse } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@knowledge/ui/card'
import { Input } from '@knowledge/ui/input'
import { DisplayPreferences, PersonalQuestionnaire, PersonalRequests, WorkspaceDiscovery } from '@/entities/person'
import { api, isApiRequestError } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { useAuthStore } from '@/stores/auth'
import { useWorkspacesStore } from '@/stores/workspaces'
import CreateProjectStep from '../components/CreateProjectStep.vue'
import { createWorkspace } from '../model/scopes'

const { t } = useI18n()
const router = useRouter()
const auth = useAuthStore()
const workspaces = useWorkspacesStore()

const name = ref('')
// A suggestion for the first project only. The API grants the creator admin access.
const roles = ['developer', 'writer', 'lead', 'support', 'other'] as const
const role = ref<typeof roles[number] | null>(null)
const workspace = ref<CreateWorkspaceResponse | null>(null)
const canCreate = computed(() => auth.me?.canCreateWorkspace === true)
const pending = ref<'create' | 'check' | 'signOut' | null>(null)
const inbox = ref<InstanceType<typeof PersonalRequests>>()
const discovery = ref<InstanceType<typeof WorkspaceDiscovery>>()
const requesting = ref(false)
const busy = computed(() => pending.value !== null || requesting.value)
const error = ref('')
const checked = ref(false)
const heading = ref<HTMLElement>()

async function create() {
  const trimmed = name.value.trim()
  if (!trimmed || busy.value || !canCreate.value) return
  pending.value = 'create'
  checked.value = false
  error.value = ''
  try {
    workspace.value = await createWorkspace(trimmed)
  } catch (e) {
    // The operator may have closed creation since sign-in.
    if (isApiRequestError(e) && e.status === 403) {
      if (auth.needsWorkspace) {
        // Keep the denial across visits to personal tools until /me refreshes it.
        if (auth.me) auth.me = { ...auth.me, canCreateWorkspace: false }
        await nextTick()
        heading.value?.focus()
      } else error.value = t('nav.noWorkspacePermission')
    } else error.value = errorMessage(e, t)
  } finally {
    pending.value = null
  }
}

// The reload picks up the new membership and the normal purpose guard. It
// also carries a request to start from a blueprint through that interview.
function finish(to = '/documents', projectSlug?: string) {
  if (workspace.value) workspaces.switchWorkspace(workspace.value.workspaceId, to, workspace.value.slug, projectSlug)
}

function resumeAccess() {
  window.location.replace('/')
}

async function checkAccess() {
  if (busy.value) return
  pending.value = 'check'
  checked.value = false
  error.value = ''
  try {
    auth.adopt(await api.get('/v1/me'))
    if (!auth.needsWorkspace || auth.verificationPending) {
      resumeAccess()
      return
    }
    await Promise.all([discovery.value?.refresh(), inbox.value?.refresh()])
    checked.value = true
  } catch {
    error.value = t('workspaceSetup.checkFailed')
  } finally {
    pending.value = null
  }
}

async function signOut() {
  if (busy.value) return
  pending.value = 'signOut'
  checked.value = false
  error.value = ''
  if (await auth.logout({ requireConfirmation: true })) await router.replace('/login')
  else {
    error.value = t('auth.signOutFailed')
    pending.value = null
  }
}
</script>

<template>
  <div class="w-full max-w-md [overflow-wrap:anywhere]">
    <Card class="border-0 bg-transparent shadow-none sm:border sm:bg-card sm:shadow-sm">
      <CardHeader>
        <h1 ref="heading" tabindex="-1" data-slot="card-title" class="text-xl font-semibold focus-visible:ring-2 focus-visible:ring-ring">
          {{ workspace ? t('workspaceSetup.created', { name: workspace.name }) : t('workspaceSetup.welcome', { name: auth.me?.displayName }) }}
        </h1>
        <CardDescription v-if="workspace">{{ t('nav.firstProjectHint') }} {{ t('workspaceSetup.next') }}</CardDescription>
        <CardDescription v-else-if="auth.me?.canRequestWorkspace">{{ t('auth.applications.createHint') }}</CardDescription>
        <CardDescription v-else>{{ t(canCreate ? 'workspaceSetup.intro' : 'workspaceSetup.noAccess') }}</CardDescription>
      </CardHeader>
      <CardContent class="space-y-5">
        <CreateProjectStep
          v-if="workspace"
          :workspace-id="workspace.workspaceId"
          :workspace-name="workspace.name"
          :initial-name="role ? t(`workspaceSetup.projects.${role}`) : undefined"
          @created="finish('/documents', $event.slug)"
          @skip="finish()"
          @wizard="finish('/projects/new')"
        />
        <template v-else>
          <PersonalQuestionnaire :disabled="busy" />
          <form v-if="canCreate" class="space-y-5" @submit.prevent="create">
            <div class="space-y-1.5">
              <label for="workspace-name" class="text-sm font-medium">{{ t('workspaceSetup.name') }}</label>
              <Input
                id="workspace-name"
                v-model="name"
                :placeholder="t('nav.workspaceNamePlaceholder')"
                maxlength="120"
                autocomplete="organization"
                :disabled="busy"
                required
              />
            </div>
            <fieldset :disabled="busy">
              <legend class="text-sm font-medium">{{ t('workspaceSetup.role') }}</legend>
              <p class="mt-1 text-xs text-muted-foreground">{{ t('workspaceSetup.roleHint') }}</p>
              <div class="mt-2 flex flex-wrap gap-2">
                <Button
                  v-for="option in roles"
                  :key="option"
                  type="button"
                  size="sm"
                  :variant="role === option ? 'default' : 'outline'"
                  :aria-pressed="role === option"
                  @click="role = role === option ? null : option"
                >{{ t(`workspaceSetup.roles.${option}`) }}</Button>
              </div>
            </fieldset>
            <details>
              <summary class="cursor-pointer text-sm font-medium">{{ t('workspaceSetup.preferences') }}</summary>
              <ul class="mt-2 divide-y rounded-md border"><DisplayPreferences /></ul>
            </details>
            <Button class="w-full" type="submit" :disabled="!name.trim() || busy">
              {{ pending === 'create' ? t('nav.creating') : t('nav.createWorkspace') }}
            </Button>
          </form>

          <section v-if="auth.needsWorkspace" aria-labelledby="personal-title" :inert="busy" class="space-y-3 text-sm inert:opacity-50" :class="{ 'border-t pt-4': canCreate }">
            <h2 id="personal-title" class="font-semibold">{{ t('workspaceSetup.personal') }}</h2>
            <p v-if="auth.me?.emailVerified" class="text-muted-foreground">{{ t('auth.verifyDone') }}</p>
            <template v-else>
              <p class="text-muted-foreground">{{ t('workspaceSetup.verifyHint') }}</p>
              <Button as-child variant="outline" class="min-h-11 w-full">
                <RouterLink to="/verify-email">{{ t('auth.verifyTitle') }}</RouterLink>
              </Button>
            </template>
            <div class="grid gap-2 sm:grid-flow-col sm:auto-cols-fr">
              <Button as-child variant="outline" class="min-h-11">
                <RouterLink to="/settings/profile">{{ t('nav.profile') }}</RouterLink>
              </Button>
              <Button v-if="auth.me?.notesEnabled === true" as-child variant="outline" class="min-h-11">
                <RouterLink to="/notes">{{ t('nav.notes') }}</RouterLink>
              </Button>
            </div>
          </section>

          <PersonalRequests
            ref="inbox" :disabled="busy" @admitted="resumeAccess" @sending="requesting = $event" @changed="discovery?.refresh()"
          />
          <WorkspaceDiscovery
            @submitted="inbox?.refresh()"
            v-if="auth.needsWorkspace && auth.me?.mode === 'session' && auth.me.emailVerified"
            ref="discovery"
            class="border-t pt-4"
            :disabled="busy"
            @sending="requesting = $event"
          />
          <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
          <Button v-if="!auth.needsWorkspace" class="w-full" type="button" variant="ghost" :disabled="busy" @click="router.replace('/documents')">
            {{ t('common.cancel') }}
          </Button>
          <div v-else class="space-y-2 border-t pt-4 text-sm">
            <h2 class="font-semibold">{{ t('workspaceSetup.join') }}</h2>
            <p class="text-muted-foreground">{{ t('workspaceSetup.ask', { email: auth.me?.email }) }}</p>
            <p v-if="checked" role="status">{{ t('workspaceSetup.waiting') }}</p>
            <div class="flex flex-col justify-between gap-2 sm:flex-row">
              <Button class="min-h-11" :variant="canCreate ? 'outline' : 'default'" type="button" :aria-disabled="busy" @click="checkAccess">
                {{ t(pending === 'check' ? 'auth.sso.checking' : 'workspaceSetup.check') }}
              </Button>
              <Button class="min-h-11" variant="ghost" type="button" :aria-disabled="busy" @click="signOut">{{ t('auth.verifySignOut') }}</Button>
            </div>
          </div>
        </template>
      </CardContent>
    </Card>
  </div>
</template>

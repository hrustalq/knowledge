<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { DEFAULT_MEMBERSHIP_ROLES, type DocumentTreeNode, type InvitationRole, type WorkspaceInvitationEntry } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { api } from '@/shared/api/queries'

const props = defineProps<{ workspaceId: string; name: string }>()
const { t } = useI18n()
const path = { id: props.workspaceId }
const invitations = ref<WorkspaceInvitationEntry[]>([])
const projects = ref<{ projectId: string; name: string }[]>([])
const pages = ref<{ documentId: string; title: string }[]>([])
const email = ref('')
const role = ref<InvitationRole>('viewer')
const projectId = ref('')
const documentId = ref('')
const busy = ref(false)
const loadingPages = ref(false)
const error = ref('')
const status = ref('')
const loaded = ref(false)

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  status.value = ''
  error.value = ''
  try {
    await action()
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}

function load() {
  return run(async () => {
    const [pending, roster] = await Promise.all([
      api.get('/v1/workspaces/{id}/invitations', { path }),
      api.get('/v1/projects', { query: { workspaceId: props.workspaceId } }),
    ])
    invitations.value = pending.invitations
    projects.value = roster.projects
    loaded.value = true
  })
}

function flatten(rows: DocumentTreeNode[], prefix = ''): { documentId: string; title: string }[] {
  return rows.flatMap(row => [
    { documentId: row.documentId, title: prefix + row.title },
    ...flatten(row.children, prefix + row.title + ' / '),
  ])
}

watch(projectId, async id => {
  documentId.value = ''
  pages.value = []
  if (!id) return
  loadingPages.value = true
  try {
    const result = await api.get('/v1/documents/tree', { query: { workspaceId: props.workspaceId, projectId: id } })
    pages.value = flatten(result.roots)
  } catch (e) {
    error.value = (e as Error).message
    projectId.value = ''
  } finally {
    loadingPages.value = false
  }
})

function send() {
  if (loadingPages.value || !email.value.trim()) return
  return run(async () => {
    const body = { email: email.value.trim(), role: role.value, projectId: projectId.value || undefined, documentId: documentId.value || undefined }
    invitations.value = (await api.post('/v1/workspaces/{id}/invitations', { path, body })).invitations
    status.value = t('invitation.sent', { email: email.value })
    email.value = ''
    role.value = 'viewer'
    projectId.value = ''
  })
}

function revoke(invitationId: string) {
  return run(async () => {
    invitations.value = (await api.delete('/v1/workspaces/{id}/invitations/{invitationId}', { path: { ...path, invitationId } })).invitations
    status.value = t('invitation.removed')
  })
}

onMounted(load)
</script>

<template>
  <section class="max-w-2xl space-y-4 text-sm">
    <h2 class="text-base font-semibold [overflow-wrap:anywhere]">{{ t('invitation.invite', { name }) }}</h2>
    <p class="text-muted-foreground">{{ t('invitation.replace') }}</p>
    <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
    <Button v-if="error" variant="outline" :disabled="busy" @click="load">{{ t('common.retry') }}</Button>
    <p v-if="status" role="status" class="break-all">{{ status }}</p>
    <form v-if="loaded" class="space-y-3" @submit.prevent="send">
      <fieldset class="grid min-w-0 gap-3 sm:grid-cols-2" :disabled="busy || loadingPages">
        <label class="grid min-w-0 gap-1">{{ t('auth.email') }}
          <Input v-model="email" type="email" required maxlength="320" autocomplete="off" />
        </label>
        <label class="grid min-w-0 gap-1">{{ t('invitation.role') }}
          <select v-model="role" class="h-10 rounded-md border bg-background px-2 focus-visible:outline-2">
            <option v-for="r in DEFAULT_MEMBERSHIP_ROLES" :key="r" :value="r">{{ t(`role.${r}`) }}</option>
          </select>
        </label>
        <label class="grid min-w-0 gap-1">{{ t('invitation.project') }}
          <select v-model="projectId" class="h-10 min-w-0 rounded-md border bg-background px-2 focus-visible:outline-2">
            <option value="">{{ t('invitation.workspaceHome') }}</option>
            <option v-for="p in projects" :key="p.projectId" :value="p.projectId">{{ p.name }}</option>
          </select>
        </label>
        <label v-if="projectId && pages.length" class="grid min-w-0 gap-1">{{ t('invitation.page') }}
          <select v-model="documentId" class="h-10 min-w-0 rounded-md border bg-background px-2 focus-visible:outline-2">
            <option value="">{{ t('invitation.projectHome') }}</option>
            <option v-for="p in pages" :key="p.documentId" :value="p.documentId">{{ p.title }}</option>
          </select>
        </label>
      </fieldset>
      <Button type="submit" class="min-h-11" :disabled="busy || loadingPages || !email.trim()">{{ t('invitation.send') }}</Button>
    </form>
    <ul class="divide-y">
      <li v-for="item in invitations" :key="item.id" class="flex flex-wrap items-center justify-between gap-2 py-2">
        <span class="break-all">{{ item.email }} · {{ t(`role.${item.role}`) }}</span>
        <Button variant="outline" class="min-h-11" :aria-label="t('invitation.revokeFor', { email: item.email })" :disabled="busy" @click="revoke(item.id)">
          {{ t('invitation.revoke') }}
        </Button>
      </li>
    </ul>
  </section>
</template>

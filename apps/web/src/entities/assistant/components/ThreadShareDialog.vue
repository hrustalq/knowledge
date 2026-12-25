<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, Link2 } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import { ASSISTANT_SHARE_MODES, canReceiveAssistantChat, type AssistantShareMode, type AssistantThreadSummary } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@knowledge/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@knowledge/ui/dropdown-menu'
import { Input } from '@knowledge/ui/input'
import { UserAvatar, useMembers } from '@/entities/person'
import { useRouteScope } from '@/shared/route-scope'
import { api } from '@/shared/api/queries'
import { useAssistantStore } from '../model/assistant.store'
import { threadLabel } from '../model/thread-label'

const props = defineProps<{ thread: AssistantThreadSummary }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const assistant = useAssistantStore()
const scope = useRouteScope()
const { members, memberOf, nameOf, query } = useMembers(() => props.thread.workspaceId)
const search = ref('')
const busy = ref('')
const error = ref('')
const people = computed(() => {
  const shares = new Map(props.thread.shares?.map(s => [s.userId, s.mode]))
  const ids = new Set(shares.keys())
  for (const member of members.value) {
    if (canReceiveAssistantChat(props.thread.createdBy, member)) ids.add(member.userId)
  }
  const term = search.value.toLowerCase().trim()
  return Array.from(ids, userId => ({
    userId, name: nameOf(userId), member: memberOf(userId), mode: shares.get(userId),
  })).filter(p => !term || [p.name, p.member?.email].some(v => v?.toLowerCase().includes(term)))
})

async function setAccess(userId: string, mode: AssistantShareMode | null) {
  busy.value = userId
  error.value = ''
  try {
    const { thread } = await api.put('/v1/assistant/threads/{id}/shares/{userId}', {
      path: { id: props.thread.id, userId }, body: { mode },
    })
    assistant.syncSummary(thread)
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = ''
  }
}

async function copyLink() {
  const url = new URL(scope.href('/assistant/' + encodeURIComponent(props.thread.id)), location.origin)
  try {
    await navigator.clipboard.writeText(url.href)
    toast.success(t('common.copied'))
  } catch {
    error.value = t('chat.share.copyFailed')
  }
}
</script>

<template>
  <Dialog open @update:open="open => { if (!open) emit('close') }">
    <DialogContent class="max-h-[90dvh] grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-3 sm:max-w-lg">
      <DialogHeader class="min-w-0">
        <DialogTitle class="truncate pr-6">{{ t('chat.share.title') }} · {{ threadLabel(thread, t('chat.untitled')) }}</DialogTitle>
        <DialogDescription>{{ t('chat.share.hint') }}</DialogDescription>
      </DialogHeader>
      <Input v-model="search" :aria-label="t('chat.share.search')" :placeholder="t('chat.share.search')" />
      <div class="quiet-scroll max-h-[45dvh] min-w-0 overflow-y-auto" :aria-busy="!!busy">
        <p v-if="query.isPending.value" class="py-3 text-sm text-muted-foreground">{{ t('common.loading') }}</p>
        <div v-else-if="query.error.value" role="alert" class="text-sm text-destructive">
          {{ query.error.value.message }}
          <Button variant="ghost" size="sm" @click="query.refetch()">{{ t('common.retry') }}</Button>
        </div>
        <p v-else-if="!people.length" class="py-3 text-sm text-muted-foreground">
          {{ search ? t('common.noMatchFor', { query: search }) : t('chat.share.empty') }}
        </p>
        <ul v-else class="divide-y">
          <li v-for="p in people" :key="p.userId" class="flex items-center gap-2 py-2">
            <UserAvatar :user-id="p.userId" :name="p.name" :src="p.member?.avatarUrl" size="sm" />
            <div class="min-w-0 flex-1">
              <p class="truncate text-sm font-medium">{{ p.name }}</p>
              <p class="truncate text-caption text-muted-foreground">{{ p.member?.email }}</p>
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger as-child>
                <Button variant="outline" size="sm" :disabled="!!busy" :aria-label="t('chat.share.accessFor', { name: p.name })">
                  {{ busy === p.userId ? t('common.saving') : t(`chat.share.${p.mode ?? 'none'}`) }}
                  <ChevronDown class="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <template v-if="p.member && canReceiveAssistantChat(thread.createdBy, p.member)">
                  <DropdownMenuItem v-for="mode in ASSISTANT_SHARE_MODES" :key="mode" :disabled="mode === p.mode" @select="setAccess(p.userId, mode)">
                    {{ t(`chat.share.${mode}`) }}
                  </DropdownMenuItem>
                </template>
                <DropdownMenuItem v-if="p.mode" variant="destructive" @select="setAccess(p.userId, null)">
                  {{ t('chat.share.remove') }}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </li>
        </ul>
      </div>
      <div>
        <p v-if="error" role="alert" class="mb-2 text-sm text-destructive">{{ error }}</p>
        <DialogFooter>
          <Button variant="outline" @click="copyLink"><Link2 class="size-4" />{{ t('chat.share.copy') }}</Button>
          <Button @click="emit('close')">{{ t('common.close') }}</Button>
        </DialogFooter>
      </div>
    </DialogContent>
  </Dialog>
</template>

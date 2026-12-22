<script setup lang="ts">
/**
 * "Add a project" as a step rather than a destination — for every place where
 * creating one is the obvious next move but not the thing the user asked for.
 *
 * It always names the workspace it is creating into, because the one caller
 * that matters most (a workspace that was created seconds ago) has not been
 * switched into yet: without the name, "Create" would look like it targets the
 * workspace still on screen behind the dialog.
 */
import { useI18n } from 'vue-i18n'
import { nextTick, onMounted, ref } from 'vue'
import { Loader2 } from 'lucide-vue-next'
import type { ProjectSummary } from '@knowledge/contracts'
import { isApiRequestError } from '@/shared/api/queries'
import { createProject } from '@/modules/projects/model/scopes'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { DialogFooter } from '@knowledge/ui/dialog'

const { t } = useI18n()

const props = defineProps<{ workspaceId: string; workspaceName?: string | null; initialName?: string }>()
const emit = defineEmits<{ created: [ProjectSummary]; skip: []; wizard: [] }>()

const name = ref(props.initialName ?? '')
const submitting = ref(false)
const error = ref<string | null>(null)
// The step mounts after the dialog already placed initial focus, so it has to
// claim the field itself.
onMounted(() => {
  void nextTick(() => document.getElementById('create-project-step-name')?.focus())
})

async function submit() {
  const trimmed = name.value.trim()
  if (!trimmed || submitting.value) return
  submitting.value = true
  error.value = null
  try {
    emit('created', await createProject(props.workspaceId, trimmed))
  } catch (e) {
    error.value =
      isApiRequestError(e) && e.status === 403
        ? t('nav.noProjectPermission')
        : (e as Error).message
    submitting.value = false
  }
}
</script>

<template>
  <form class="space-y-4" @submit.prevent="submit">
    <div class="space-y-1.5">
      <label
        for="create-project-step-name"
        class="text-muted-foreground block text-caption font-semibold tracking-wider uppercase"
      >
        {{ t('nav.projectName') }}
      </label>
      <Input
        id="create-project-step-name"
        v-model="name"
        maxlength="120"
        :placeholder="t('nav.projectNamePlaceholder')"
        :aria-invalid="error !== null || undefined"
        :disabled="submitting"
        autocomplete="off"
      />
      <p class="text-muted-foreground text-xs">
        {{ t('nav.projectGoesInto', { scope: workspaceName ?? t('nav.theNewWorkspace') }) }}
      </p>
    </div>

    <p v-if="error" role="alert" class="text-destructive text-xs">{{ error }}</p>

    <!-- The wizard runs inside the active workspace, so this switches into the
         new one first (a reload) and lands there. -->
    <button
      type="button"
      class="text-primary text-xs underline-offset-2 hover:underline disabled:opacity-50"
      :disabled="submitting"
      @click="emit('wizard')"
    >
      {{ t('scaffold.fromWorkspaceDialog') }}
    </button>

    <DialogFooter class="pt-2">
      <Button type="button" variant="ghost" :disabled="submitting" @click="emit('skip')">
        {{ t('nav.skipForNow') }}
      </Button>
      <Button type="submit" :disabled="submitting || !name.trim()">
        <Loader2 v-if="submitting" class="size-4 animate-spin" />
        {{ submitting ? t('common.creating') : t('nav.createProject') }}
      </Button>
    </DialogFooter>
  </form>
</template>

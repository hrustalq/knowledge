<script setup lang="ts">
/**
 * The person's notes switch (#1594, docs/features/88 § The second opt-in is the
 * person's), on /settings/features beside the workspace sections.
 *
 * It is the person's own row (`PATCH /v1/me/notes`), never a `WorkspaceFeature`:
 * a workspace admin must not be able to hide a person's notes, so this block
 * renders for every member, above the page's admin gate, and carries no
 * workspace id.
 *
 * The block shows the **effective** availability, `me.notesEnabled` (the AND of
 * the person's row and the server's `NOTES_ENABLED` ceiling), because that is
 * what every notes route answers to. Saving stores the person's row and re-reads
 * `/me`; a stored `true` that leaves `/me` still false means the ceiling is off,
 * and the block then says the server does not offer notes — never a toast
 * blaming the person for a switch they just turned on.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import { NotebookPen, ServerOff } from 'lucide-vue-next'
import { api } from '@/shared/api/queries'
import { errorMessage } from '@/shared/api/errors'
import { useAuthStore } from '@/stores/auth'
import { Checkbox } from '@knowledge/ui/checkbox'
import { PageState } from '@knowledge/ui/layout'

const { t } = useI18n()
const auth = useAuthStore()

const on = computed(() => auth.me?.notesEnabled === true)
const saving = ref(false)
/**
 * The ceiling, learned the only way the client can: a save that stored `true`
 * while the effective value stayed false. Cleared by a save that takes effect.
 */
const ceiling = ref(false)

async function toggle(next: boolean) {
  if (saving.value) return
  saving.value = true
  try {
    const answer = await api.patch('/v1/me/notes', { body: { enabled: next } })
    await auth.reload()
    ceiling.value = answer.enabled && auth.me?.notesEnabled !== true
    if (!ceiling.value) toast.success(next ? t('notes.switchedOn') : t('notes.switchedOff'))
  } catch (error) {
    toast.error(errorMessage(error, t))
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="space-y-3">
    <!-- The ceiling is off: the person's row was stored, and the server still
         refuses every notes route. Nothing they can do here changes that. -->
    <PageState
      v-if="ceiling"
      state="empty"
      :icon="ServerOff"
      :title="t('notes.serverOffTitle')"
      :description="t('notes.serverOff')"
    />

    <section aria-labelledby="notes-switch" class="space-y-1.5">
      <h2 id="notes-switch" class="sr-only">{{ t('notes.switch') }}</h2>
      <label class="flex items-start gap-3">
        <Checkbox
          :model-value="on"
          :disabled="saving"
          class="mt-0.5"
          @update:model-value="(value) => void toggle(value === true)"
        />
        <span>
          <span class="block text-sm font-medium">{{ t('notes.switch') }}</span>
          <span class="text-muted-foreground kn-measure block text-xs">{{ t('notes.switchHint') }}</span>
        </span>
      </label>
      <p class="text-muted-foreground flex items-center gap-1.5 text-xs">
        <NotebookPen class="size-3.5" aria-hidden="true" />
        {{ t('notes.switchWhere') }}
      </p>
    </section>
  </div>
</template>

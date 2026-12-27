<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@knowledge/ui/card'
import { confirm } from '@knowledge/ui/confirm'
import { PersonalQuestionnaire } from '@/entities/person'
import { declineSetup, setupOffer, type SetupOffer } from '../model/personal-setup'

const props = defineProps<{ offer: SetupOffer; owner: string | undefined; busy: boolean }>()
const emit = defineEmits<{ proceed: [] }>()
const { t } = useI18n()
const owner = props.owner
const lifetime = new AbortController()
const current = ref<SetupOffer | undefined>(props.offer)
const refreshing = ref(false)
const heading = ref<HTMLElement>()
const alert = ref<HTMLElement>()
const failed = ref(false)
const saving = ref(false)
const button = 'h-auto min-h-11 w-full whitespace-normal focus-visible:ring-2 focus-visible:ring-ring'
onUnmounted(() => lifetime.abort())

// Closing a saved questionnaire can change both the revision and the
// available actions. Keep Continue available during the refresh.
async function refresh() {
  refreshing.value = true
  failed.value = false
  current.value = await setupOffer()
  refreshing.value = false
  // Removing the focused trigger sends focus to the body. Leave a person
  // who already moved to Continue (or another control) where they are.
  await nextTick()
  if (!current.value && document.activeElement === document.body) heading.value?.focus()
}

async function decline() {
  if (!current.value || saving.value || props.busy || refreshing.value) return
  const leave = await confirm({
    title: t('personalSetup.decline'),
    description: t('personalSetup.confirm'),
    action: t('personalSetup.decline'),
  }, lifetime.signal)
  if (!leave) return
  saving.value = true
  failed.value = false
  try {
    await declineSetup(owner)
    current.value = undefined
    emit('proceed')
  } catch {
    failed.value = true
    await nextTick()
    alert.value?.focus()
  } finally {
    saving.value = false
  }
}

onMounted(() => heading.value?.focus())
</script>

<template>
  <div class="w-full max-w-md wrap-anywhere">
    <Card class="gap-5 shadow-sm">
      <CardHeader>
        <h1 ref="heading" tabindex="-1" class="text-xl font-semibold focus-visible:outline-2 focus-visible:outline-offset-4">
          {{ t('personalSetup.title') }}
        </h1>
        <CardDescription v-if="current">{{ t(current.draft ? 'personalSetup.resume' : 'personalSetup.intro') }}</CardDescription>
      </CardHeader>
      <CardContent class="space-y-3 text-sm">
        <slot />
        <p v-if="failed" ref="alert" role="alert" tabindex="-1" class="text-destructive focus-visible:outline-2">{{ t('personalSetup.failed') }}</p>
        <Button :class="button" :disabled="busy || saving" @click="emit('proceed')">{{ t('personalSetup.continue') }}</Button>
        <PersonalQuestionnaire
          v-if="current" :disabled="busy || saving" :refreshing="refreshing" :expected-user-id="owner"
          :entry-label="t(current.draft ? 'personalSetup.openDraft' : 'personalSetup.start')"
          @closed="refresh"
        />
        <Button v-if="current" :class="button" variant="ghost" :disabled="busy || saving || refreshing" @click="decline">{{ t('personalSetup.decline') }}</Button>
      </CardContent>
    </Card>
  </div>
</template>

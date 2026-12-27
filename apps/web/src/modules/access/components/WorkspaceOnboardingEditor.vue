<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { SUPPORTED_LOCALES, type Locale, type WorkspaceOnboardingContent, type WorkspaceOnboardingResponse } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { confirm } from '@knowledge/ui/confirm'
import { api, isApiRequestError } from '@/shared/api/queries'
import { errorReason } from '@/shared/api/errors'
import WorkspaceOnboardingFields from './WorkspaceOnboardingFields.vue'
import WorkspaceOnboardingPreview from './WorkspaceOnboardingPreview.vue'

const props = defineProps<{ workspaceId: string }>()
const { t, locale } = useI18n()
const path = { id: props.workspaceId }
const endpoint = '/v1/workspaces/{id}/onboarding'
const lang = ref<Locale>(locale.value === 'ru' ? 'ru' : 'en')
const fields = ref<InstanceType<typeof WorkspaceOnboardingFields>>()
const alert = ref<HTMLElement>()
const heading = ref<HTMLElement>()
const draft = ref<WorkspaceOnboardingContent>()
const current = shallowRef<WorkspaceOnboardingResponse>()
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(current.value?.content))
const busy = ref(false)
const stale = ref(false)
const error = ref('')
const saved = ref(false)

function adopt(data: WorkspaceOnboardingResponse) {
  current.value = data
  draft.value = structuredClone(data.content)
  stale.value = false
  error.value = ''
}

function failure(e: unknown, fallback: string) {
  if (isApiRequestError(e) && [401, 403, 404].includes(e.status)) {
    current.value = undefined
    draft.value = undefined
    stale.value = false
    error.value = 'denied'
    return
  }
  error.value = fallback
}

async function load() {
  busy.value = true
  error.value = ''
  try {
    const data = await api.get(endpoint, { path })
    if (!draft.value) {
      adopt(data)
    } else {
      stale.value = data.revision !== current.value?.revision
      current.value = data
      error.value = stale.value ? 'conflict' : 'restricted'
    }
  } catch (e) {
    failure(e, 'loadFailed')
  } finally {
    busy.value = false
    await nextTick()
    alert.value?.focus()
  }
}

async function save() {
  if (!current.value || !draft.value || busy.value || stale.value || !dirty.value) return
  error.value = ''
  if (!await fields.value?.validate()) {
    error.value = 'invalid'
    return
  }
  busy.value = true
  try {
    adopt(await api.put(endpoint, { path, body: { revision: current.value.revision, content: draft.value } }))
    saved.value = true
  } catch (e) {
    if (isApiRequestError(e) && (e.status === 409 || errorReason(e) === 'unavailable')) {
      await load()
    } else {
      failure(e, 'saveFailed')
    }
  } finally {
    busy.value = false
    await nextTick()
    alert.value?.focus()
  }
}

function resolve(discard: boolean) {
  if (discard && current.value) adopt(current.value)
  stale.value = false
  error.value = ''
  void nextTick(() => heading.value?.focus())
}

onMounted(load)
onBeforeRouteLeave(() => !dirty.value || confirm({
  title: t('workspaceOnboarding.leave'), description: t('workspaceOnboarding.leaveHint'),
  action: t('common.discard'), destructive: true,
}))
watch(dirty, (active, _, cleanup) => {
  if (!active) return
  saved.value = false
  const warn = (event: BeforeUnloadEvent) => event.preventDefault()
  window.addEventListener('beforeunload', warn)
  cleanup(() => window.removeEventListener('beforeunload', warn))
})
</script>

<template>
  <form novalidate class="onboarding space-y-5" @submit.prevent="save">
    <template v-if="draft && current">
      <h2 ref="heading" tabindex="-1" class="text-lg font-semibold">{{ t('workspaceOnboarding.local') }}</h2>
      <fieldset class="min-w-0" :disabled="busy">
        <WorkspaceOnboardingFields ref="fields" v-model="draft" :capabilities="current.capabilities" />
      </fieldset>
    </template>
    <p v-if="error" ref="alert" tabindex="-1" role="alert" class="text-sm text-destructive">{{ t(`workspaceOnboarding.${error}`) }}</p>
    <Button v-if="!current || error === 'loadFailed'" type="button" variant="outline" :disabled="busy" @click="load">
      {{ t('workspaceOnboarding.reload') }}
    </Button>
    <div v-else class="flex flex-wrap items-center gap-3">
      <Button type="submit" :disabled="busy || !dirty || stale">{{ t('workspaceOnboarding.save') }}</Button>
      <a href="#onboarding-preview" class="text-sm underline underline-offset-4">{{ t('workspaceOnboarding.preview') }}</a>
    </div>
    <p v-if="busy || (saved && !dirty)" role="status" class="text-sm">{{ busy ? t('common.loading') : t('workspaceOnboarding.saved') }}</p>

    <section v-if="draft && current" id="onboarding-preview" tabindex="-1" class="space-y-4 border-t pt-4" aria-labelledby="preview-heading">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <h2 id="preview-heading" class="text-lg font-semibold">{{ t('workspaceOnboarding.preview') }}</h2>
        <label class="flex flex-wrap items-center gap-2 text-sm">
          {{ t('workspaceOnboarding.language') }}
          <select v-model="lang" class="rounded-md border bg-background p-2">
            <option v-for="code in SUPPORTED_LOCALES" :key="code" :value="code">{{ t(`workspaceOnboarding.${code}`) }}</option>
          </select>
        </label>
      </div>
      <div class="space-y-2 rounded-lg border border-primary/40 bg-primary/5 p-4">
        <h3 class="font-semibold">{{ t('workspaceOnboarding.local') }}</h3>
        <WorkspaceOnboardingPreview :content="draft" :lang="lang" :capabilities="current.capabilities" />
      </div>
      <div v-if="stale" class="space-y-3 rounded-lg border p-4">
        <h3 class="font-semibold">{{ t('workspaceOnboarding.latest') }}</h3>
        <WorkspaceOnboardingPreview :content="current.content" :lang="lang" :capabilities="current.capabilities" />
        <div class="flex flex-wrap gap-2">
          <Button type="button" variant="outline" @click="resolve(true)">{{ t('workspaceOnboarding.discard') }}</Button>
          <Button type="button" variant="outline" @click="resolve(false)">{{ t('workspaceOnboarding.keep') }}</Button>
        </div>
      </div>
      <div class="space-y-3 rounded-lg border p-4">
        <h3 class="font-semibold">{{ t('workspaceOnboarding.inherited', { version: current.inherited.version }) }}</h3>
        <ul class="divide-y text-sm [overflow-wrap:anywhere]">
          <li v-for="(question, i) in current.inherited.questions" :key="i" class="space-y-1 py-2">
            <p :lang="lang" class="font-medium">{{ question.prompt[lang] }}</p>
            <p class="text-muted-foreground">{{ t(`questionnaire.audience.${question.audience}`) }}</p>
            <p :lang="lang">{{ question.options.map(option => option[lang]).join(' · ') }}</p>
          </li>
        </ul>
      </div>
    </section>
  </form>
</template>

<style scoped>
.onboarding :deep(:focus-visible) {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}
</style>

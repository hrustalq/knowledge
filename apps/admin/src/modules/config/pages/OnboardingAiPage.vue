<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AdminOnboardingAiResponse } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { PageLayout, PageState } from '@knowledge/ui/layout'
import { api, isApiRequestError } from '@/shared/api/queries'

const { t } = useI18n()
const url = '/v1/admin/onboarding/ai'
const current = ref<AdminOnboardingAiResponse>()
const limits = ['monthlyCents', 'requestCents', 'perMinute'] as const
const draft = ref({ baseUrl: '', model: '', monthlyCents: 0, requestCents: 0, perMinute: 0 })
const key = ref('')
const busy = ref(false)
const stale = ref(false)
const error = ref('')
const notice = ref<HTMLElement>()
const changed = computed(() => {
  const saved = current.value
  return saved && (key.value || saved.baseUrl !== draft.value.baseUrl || saved.model !== draft.value.model
    || limits.some(field => saved[field] !== draft.value[field]))
})

async function update(action: 'load' | 'configure' | 'enable' | 'disable' | 'remove-key') {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const revision = current.value?.revision
    let saved: AdminOnboardingAiResponse
    if (!revision || action === 'load') saved = await api.get(url)
    else if (action === 'configure') {
      saved = await api.put(url, { body: { revision, ...draft.value, apiKey: key.value || undefined } })
    } else saved = await api.patch(url, { body: { revision, action } })
    current.value = saved
    const { baseUrl, model, monthlyCents, requestCents, perMinute } = saved
    draft.value = { baseUrl, model, monthlyCents, requestCents, perMinute }
    stale.value = false
  } catch (e) {
    stale.value = isApiRequestError(e) && e.status === 409
    error.value = t(stale.value ? 'admin.access.stale' : 'admin.ai.failed')
  } finally {
    key.value = ''
    busy.value = false
    await nextTick()
    notice.value?.focus()
  }
}
onMounted(() => update('load'))
</script>

<template>
  <PageLayout :title="t('admin.ai.title')" :subtitle="t('admin.ai.scope')">
    <div class="ai max-w-2xl space-y-5 text-sm wrap-anywhere">
      <PageState v-if="!current && busy" state="loading" :rows="4" />
      <div v-else ref="notice" tabindex="-1" class="space-y-2 rounded-md border p-4">
        <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
        <Button v-if="stale || !current" variant="outline" :disabled="busy" @click="update('load')">
          {{ t('admin.access.reload') }}
        </Button>
        <template v-if="current">
          <p role="status" class="font-display text-base font-semibold">{{ t(current.enabled ? 'admin.ai.on' : 'admin.ai.off') }}</p>
          <template v-if="current.baseUrl">
            <p>{{ current.baseUrl }} · {{ current.model }}</p>
            <p>{{ t('admin.ai.summary', { cap: current.monthlyCents, cost: current.requestCents, rate: current.perMinute, used: current.reservedCents }) }}</p>
            <p v-if="current.keyStatus !== 'ok'" class="text-destructive">{{ t('admin.ai.noKey') }}</p>
            <div class="flex flex-col gap-2 sm:flex-row">
              <Button v-if="current.enabled" :disabled="busy || stale" variant="outline" @click="update('disable')">
                {{ t('admin.ai.disable') }}
              </Button>
              <Button v-else :disabled="busy || stale || !!changed || current.keyStatus !== 'ok'" @click="update('enable')">
                {{ t('admin.ai.enable') }}
              </Button>
              <Button v-if="current.keyStatus !== 'none'" :disabled="busy || stale" variant="outline" @click="update('remove-key')">
                {{ t('admin.ai.remove') }}
              </Button>
            </div>
          </template>
        </template>
      </div>
      <form v-if="current" @submit.prevent="update('configure')">
        <fieldset :disabled="busy || stale" class="min-w-0 space-y-4">
          <legend class="font-display text-base font-semibold">{{ t('admin.ai.configure') }}</legend>
          <label>{{ t('admin.ai.endpoint') }}
            <input v-model.trim="draft.baseUrl" type="url" maxlength="256" required />
          </label>
          <label>{{ t('admin.ai.model') }}<input v-model.trim="draft.model" maxlength="128" required /></label>
          <label>{{ t('admin.ai.key') }}
            <input v-model.trim="key" type="password" autocomplete="new-password" maxlength="4096"
              :required="current.keyStatus !== 'ok' || draft.baseUrl !== current.baseUrl" />
          </label>
          <p class="text-muted-foreground">{{ t('admin.ai.keyHint') }}</p>
          <div class="grid gap-3 sm:grid-cols-3">
            <label v-for="field in limits" :key="field" class="flex min-w-0 flex-col justify-between">
              {{ t('admin.ai.' + field) }}
              <input v-model.number="draft[field]" type="number" min="1" step="1" required />
            </label>
          </div>
          <p class="text-muted-foreground">{{ t('admin.ai.costHint') }}</p>
          <Button type="submit" :disabled="!changed" class="h-auto min-h-11 whitespace-normal">{{ t('admin.ai.save') }}</Button>
        </fieldset>
      </form>
    </div>
  </PageLayout>
</template>

<style scoped>
label { display: block; }
input { display: block; margin-top: .25rem; width: 100%; min-height: 2.75rem; padding: .5rem .75rem; border: 1px solid var(--border); border-radius: .375rem; }
.ai :deep(:focus-visible) { outline: 2px solid var(--primary); outline-offset: 3px; }
</style>

<script setup lang="ts">
/**
 * Add or edit one provider's connection: a new one, an existing one, or the default.
 * A new provider can create its first model and route all work to it; the row
 * manages every model after that.
 *
 * One form because they are one thing to the reader, with the default's differences
 * kept honest. It has no name and no off switch (its off is provider `none`), it
 * carries its own implicit model and that model's price, and every field is an
 * override of the environment: empty means "keep inheriting", and the placeholder
 * shows what is inherited. The provider select cannot be empty, so an untouched one
 * is sent as null for the same reason.
 *
 * It saves on its own rather than through the page's Save bar, as profiles always
 * have, so a provider is one act wherever it sits in the list.
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import { PROVIDER_DEFAULTS } from '@knowledge/contracts'
import type { AiDiscoveredModel, AiProvider, AiProviderKind, AiSettingsResponse } from '@knowledge/contracts'
import { blankToNull } from '@knowledge/utils/blank-to-null'
import { useApiMutation } from '@/shared/api/queries'
import { api } from '@/shared/api/client'
import { errorMessage } from '@/shared/api/errors'
import { getWorkspaceId } from '@/shared/api/api'
import { createLocalSearch } from '@/shared/utils/local-search'
import { formatPrice } from '@/shared/utils/format'
import { discoveredPrice, hasDiscoveredPrice } from '@/modules/assistant/model/discovered'
import { Button } from '@knowledge/ui/button'
import { Checkbox } from '@knowledge/ui/checkbox'
import { confirm } from '@knowledge/ui/confirm'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@knowledge/ui/dialog'
import { Input } from '@knowledge/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@knowledge/ui/select'
import { noDefaultYet, type ProviderDialogTarget } from '@/modules/assistant/model/provider-rows'
import { usePriceFields } from '@/modules/assistant/model/use-price-fields'
import AiPriceFields from './AiPriceFields.vue'

const props = defineProps<{ target: ProviderDialogTarget; settings: AiSettingsResponse }>()
const open = defineModel<boolean>('open', { required: true })

const { t } = useI18n()
const workspaceId = getWorkspaceId()

const invalidates = () => [['/v1/ai/providers'], ['/v1/ai/settings'], ['/v1/ai/providers/choices'], ['/v1/ai/models'], ['/v1/ai/models/choices']]
const createProvider = useApiMutation('post', '/v1/ai/providers', { invalidates })
const updateProvider = useApiMutation('patch', '/v1/ai/providers/{id}', { invalidates })
const saveSettings = useApiMutation('patch', '/v1/ai/settings', { invalidates })
const saving = computed(() => createProvider.isPending.value || updateProvider.isPending.value || saveSettings.isPending.value)

const isDefault = computed(() => props.target.kind === 'default')
const profile = computed(() => (props.target.kind === 'profile' ? props.target.provider : null))

const EMPTY_FORM = {
  name: '',
  provider: 'deepseek' as AiProvider,
  baseUrl: '',
  model: '',
  makeDefault: false,
  apiKey: '',
  clearKey: false,
}
const form = ref({ ...EMPTY_FORM })

function reset() {
  clearDiscovered()
  const s = props.settings
  const p = profile.value
  if (p) {
    form.value = { ...EMPTY_FORM, name: p.name, provider: p.provider, baseUrl: p.baseUrl ?? '' }
    price.load()
  } else if (isDefault.value) {
    form.value = {
      ...EMPTY_FORM,
      provider: s.provider,
      baseUrl: s.sources.baseUrl === 'db' ? s.baseUrl : '',
      model: s.sources.model === 'db' ? s.model : '',
    }
    price.load(s)
  } else {
    const kind = EMPTY_FORM.provider
    form.value = {
      ...EMPTY_FORM,
      makeDefault: noDefaultYet(s),
      baseUrl: PROVIDER_DEFAULTS[kind]?.baseUrl ?? '',
      model: PROVIDER_DEFAULTS[kind]?.model ?? '',
    }
    price.load()
  }
}

watch(open, (isOpen) => {
  if (isOpen) reset()
})

const off = computed(() => form.value.provider === 'none')
const kindDefaults = computed(() => PROVIDER_DEFAULTS[form.value.provider])

/**
 * A new provider needs only its key: choosing a kind fills the base URL and a
 * sensible default model, and switching kind swaps only what the previous fill
 * wrote (a hand-typed value stays).
 */
watch(
  () => form.value.provider,
  (kind, previous) => {
    if (props.target.kind !== 'new') return
    const next = PROVIDER_DEFAULTS[kind]
    const prev = previous ? PROVIDER_DEFAULTS[previous] : undefined
    const f = form.value
    if (!f.baseUrl || (prev && f.baseUrl === prev.baseUrl)) f.baseUrl = next?.baseUrl ?? ''
    if (!f.model || (prev && f.model === prev.model)) f.model = next?.model ?? ''
  },
)

/**
 * What an empty field resolves to. Only the default inherits the environment,
 * and only while its provider is the inherited one: `AiConfigService.resolve`
 * drops the env model and URL once a workspace names a provider of its own.
 */
function inherited(field: 'baseUrl' | 'model'): string | undefined {
  const s = props.settings
  const fromEnv = isDefault.value && s.sources.provider === 'env' && form.value.provider === s.provider
  if (fromEnv && s.sources[field] === 'env' && s[field]) return s[field]
  return kindDefaults.value?.[field]
}
const inheritedBaseUrl = computed(() => inherited('baseUrl'))
const inheritedModel = computed(() => inherited('model'))

/** The default's own model: what its price below applies to. A new provider prices the model it is created with. */
const price = usePriceFields(
  () => form.value.model.trim() || (isDefault.value ? inheritedModel.value || '' : ''),
  () => form.value.provider,
)

/** A price applies to a model: the default's implicit one, or the one a new provider is created with (#1760). */
const pricesApply = computed(() => isDefault.value || (props.target.kind === 'new' && form.value.model.trim() !== ''))

// ---- Fetch models: ask the connection as typed, before anything is saved ----

const discovering = ref(false)
const discoverError = ref<string | null>(null)
const discovered = ref<AiDiscoveredModel[]>([])
const discoverFilter = ref('')

const searchDiscovered = computed(() =>
  createLocalSearch(discovered.value, { text: (model) => `${model.code} ${model.name ?? ''}`, allWords: true }),
)
const shownDiscovered = computed(() => {
  const needle = discoverFilter.value.trim()
  return needle ? searchDiscovered.value(needle).map((hit) => hit.item) : discovered.value
})

function clearDiscovered() {
  discovering.value = false
  discoverError.value = null
  discovered.value = []
  discoverFilter.value = ''
}

/**
 * The key typed here rides on this one request and is never sent on save unless
 * the admin saves it: the endpoint dials the connection, stores nothing and
 * reports the upstream's refusal verbatim so typing a code by hand still works.
 */
async function fetchModels() {
  clearDiscovered()
  discovering.value = true
  try {
    const result = await api.post('/v1/ai/models/discover', {
      body: {
        workspaceId,
        provider: form.value.provider as AiProviderKind,
        baseUrl: blankToNull(form.value.baseUrl),
        apiKey: blankToNull(form.value.apiKey),
      },
    })
    discovered.value = result.models
    if (!result.ok) discoverError.value = result.error ?? t('ai.models.fetchFailed')
    else if (!result.models.length) discoverError.value = t('ai.models.fetchEmpty')
  } catch (e) {
    discoverError.value = errorMessage(e, t)
  } finally {
    discovering.value = false
  }
}

function pickDiscovered(model: AiDiscoveredModel) {
  form.value.model = model.code
  const listed = discoveredPrice(model)
  if (listed) price.load(listed)
}

const discoveredPriceText = (model: AiDiscoveredModel) =>
  t('ai.providerRow.price', {
    prompt: formatPrice(model.pricePromptPerMTok ?? 0),
    completion: formatPrice(model.priceCompletionPerMTok ?? 0),
  })

/** Anything stored for the default that the reset below would hand back to the environment. */
const hasOverrides = computed(() => {
  const s = props.settings
  return (
    isDefault.value &&
    (s.sources.provider === 'db' ||
      s.sources.baseUrl === 'db' ||
      s.sources.model === 'db' ||
      s.sources.apiKey === 'db' ||
      s.pricePromptPerMTok !== null ||
      s.priceCompletionPerMTok !== null ||
      s.priceCachedPerMTok !== null)
  )
})

const storedKeyHint = computed(() => {
  if (isDefault.value) return props.settings.sources.apiKey === 'db' ? props.settings.apiKeyHint : null
  return profile.value?.apiKeyHint ?? null
})

const keyPlaceholder = computed(() => {
  if (form.value.clearKey) return isDefault.value ? t('ai.providerDialog.keyClearedEnv') : t('ai.providerDialog.keyClearedDefault')
  if (!props.settings.canStoreSecrets) return t('ai.noEncryptionKey')
  if (storedKeyHint.value) return storedKeyHint.value
  if (isDefault.value) return props.settings.hasApiKey ? t('ai.setInEnvironment') : t('ai.notConfigured')
  return t('ai.providerDialog.keyOptional')
})

const keyField = computed(() => (form.value.clearKey ? { apiKey: null } : form.value.apiKey ? { apiKey: form.value.apiKey } : {}))

async function submit() {
  if (pricesApply.value && !price.valid.value) return
  const f = form.value
  try {
    if (isDefault.value) {
      const s = props.settings
      await saveSettings.mutateAsync({
        body: {
          workspaceId,
          provider: f.provider === s.provider && s.sources.provider === 'env' ? null : f.provider,
          baseUrl: off.value ? null : blankToNull(f.baseUrl),
          model: off.value ? null : blankToNull(f.model),
          ...price.prices.value,
          ...keyField.value,
        },
      })
      toast.success(t('ai.settingsSaved'))
    } else {
      const fields = {
        name: f.name.trim(),
        provider: f.provider as AiProviderKind,
        baseUrl: blankToNull(f.baseUrl),
        ...keyField.value,
      }
      if (profile.value) {
        await updateProvider.mutateAsync({ path: { id: profile.value.id }, body: fields })
        toast.success(t('ai.providerUpdated'))
      } else {
        const model = f.model.trim()
        const body = { workspaceId, ...fields, model: model || undefined, makeDefault: f.makeDefault }
        // The model's price rides on the same save (#1760); without a model there is nothing to price.
        if (model) Object.assign(body, price.prices.value)
        await createProvider.mutateAsync({ body })
        toast.success(t('ai.providerAdded'))
      }
    }
    open.value = false
  } catch (e) {
    toast.error(errorMessage(e, t))
  }
}

async function useEnvironment() {
  const ok = await confirm({
    title: t('ai.providerDialog.resetTitle'),
    description: t('ai.providerDialog.resetDesc'),
    action: t('ai.providerDialog.reset'),
    destructive: true,
  })
  if (!ok) return
  try {
    await saveSettings.mutateAsync({
      body: { workspaceId, provider: null, baseUrl: null, model: null, apiKey: null, pricePromptPerMTok: null, priceCompletionPerMTok: null, priceCachedPerMTok: null, priceCurrency: null },
    })
    toast.success(t('ai.settingsSaved'))
    open.value = false
  } catch (e) {
    toast.error(errorMessage(e, t))
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>
          {{ isDefault ? t('ai.providerDialog.defaultTitle') : profile ? t('ai.editProvider') : t('ai.addProvider') }}
        </DialogTitle>
        <DialogDescription>
          {{ isDefault ? t('ai.providerDialog.defaultDesc') : t('ai.providerDialogDesc') }}
        </DialogDescription>
      </DialogHeader>

      <form id="provider-form" class="space-y-4" @submit.prevent="submit">
        <label v-if="!isDefault" class="block space-y-1.5">
          <span class="text-muted-foreground text-xs font-medium">{{ t('ai.name') }}</span>
          <Input v-model="form.name" required placeholder="DeepSeek prod" />
        </label>

        <div class="grid gap-4 sm:grid-cols-2">
          <label class="block space-y-1.5" :class="(off || target.kind === 'profile') && 'sm:col-span-2'">
            <span class="text-muted-foreground text-xs font-medium">{{ t('ai.provider') }}</span>
            <Select v-model="form.provider">
              <SelectTrigger class="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem v-if="isDefault" value="none">{{ t('ai.providerNone') }}</SelectItem>
                <SelectItem value="deepseek">DeepSeek</SelectItem>
                <SelectItem value="gen-api">GenAPI (gen-api.ru)</SelectItem>
                <SelectItem value="opencode">{{ t('ai.opencode') }}</SelectItem>
                <SelectItem value="opencode-go">{{ t('ai.opencodeGo') }}</SelectItem>
                <SelectItem value="openai-compatible">{{ t('ai.openaiCompatible') }}</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <div v-if="(isDefault || target.kind === 'new') && !off" class="block space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <label for="provider-model" class="text-muted-foreground text-xs font-medium">{{ t('ai.model') }}</label>
              <Button
                v-if="target.kind === 'new'"
                type="button"
                variant="ghost"
                size="sm"
                class="h-6 shrink-0 px-2 text-xs"
                :disabled="discovering"
                :aria-busy="discovering"
                @click="fetchModels"
              >
                {{ discovering ? t('ai.models.fetching') : t('ai.models.fetch') }}
              </Button>
            </div>
            <Input
              id="provider-model"
              v-model="form.model"
              :required="isDefault ? !inheritedModel : form.makeDefault"
              :placeholder="target.kind === 'new' ? t('ai.providerDialog.modelId') : (inheritedModel ?? t('ai.providerDialog.modelId'))"
            />
          </div>
        </div>

        <div v-if="target.kind === 'new' && (discoverError || discovered.length)" class="space-y-2">
          <p v-if="discoverError" role="alert" class="space-y-1 text-xs">
            <span class="block">{{ t('ai.providerDialog.fetchRefused') }}</span>
            <span class="text-destructive block break-words">{{ discoverError }}</span>
          </p>
          <template v-else>
            <Input
              v-model="discoverFilter"
              type="search"
              :placeholder="t('ai.models.filter')"
              :aria-label="t('ai.models.filter')"
            />
            <ul class="max-h-56 divide-y overflow-y-auto rounded-lg border">
              <li v-for="m in shownDiscovered" :key="m.code">
                <button
                  type="button"
                  class="hover:bg-accent/50 focus-visible:ring-ring flex w-full flex-col items-start gap-0.5 px-3 py-1.5 text-left focus-visible:ring-2 focus-visible:outline-none"
                  :class="form.model.trim() === m.code && 'bg-accent/60'"
                  :aria-pressed="form.model.trim() === m.code"
                  @click="pickDiscovered(m)"
                >
                  <span class="font-mono text-xs break-all">{{ m.code }}</span>
                  <span v-if="m.name" class="text-muted-foreground text-xs">{{ m.name }}</span>
                  <span v-if="hasDiscoveredPrice(m)" class="text-muted-foreground text-[11px] tabular-nums">
                    {{ discoveredPriceText(m) }}
                  </span>
                </button>
              </li>
              <li v-if="!shownDiscovered.length" class="text-muted-foreground px-3 py-3 text-sm">
                {{ t('ai.models.filterEmpty') }}
              </li>
            </ul>
          </template>
        </div>

        <label v-if="target.kind === 'new'" class="flex items-start gap-2.5">
          <Checkbox
            class="mt-0.5"
            :model-value="form.makeDefault"
            @update:model-value="form.makeDefault = $event === true"
          />
          <span class="text-sm leading-snug">
            {{ t('ai.providerDialog.makeDefault') }}
            <span class="text-muted-foreground mt-0.5 block text-xs">{{ t('ai.providerDialog.makeDefaultHint') }}</span>
          </span>
        </label>

        <template v-if="!off">
          <label class="block space-y-1.5">
            <span class="text-muted-foreground text-xs font-medium">{{ t('ai.baseUrl') }}</span>
            <Input v-model="form.baseUrl" :required="!inheritedBaseUrl" :placeholder="inheritedBaseUrl ?? 'https://host/v1'" />
          </label>

          <div class="space-y-1.5">
            <label for="provider-key" class="text-muted-foreground block text-xs font-medium">{{ t('ai.apiKey') }}</label>
            <div class="flex items-center gap-2">
              <Input
                id="provider-key"
                v-model="form.apiKey"
                type="password"
                autocomplete="off"
                :disabled="form.clearKey || !settings.canStoreSecrets"
                :placeholder="keyPlaceholder"
              />
              <Button
                v-if="storedKeyHint"
                type="button"
                variant="outline"
                size="sm"
                class="shrink-0"
                @click="
                  form.clearKey = !form.clearKey;
                  form.apiKey = ''
                "
              >
                {{ form.clearKey ? t('ai.keep') : t('common.clear') }}
              </Button>
            </div>
            <p v-if="!settings.canStoreSecrets" class="text-muted-foreground text-xs">{{ t('ai.noSecretKey') }}</p>
            <p v-else-if="storedKeyHint && !form.clearKey" class="text-muted-foreground text-xs">{{ t('ai.leaveEmptyToKeep') }}</p>
          </div>

          <AiPriceFields v-if="pricesApply" :price="price" />
        </template>
        <p v-else class="text-muted-foreground text-xs">{{ t('ai.providerRow.noneHint') }}</p>
      </form>

      <DialogFooter class="sm:justify-between">
        <Button v-if="hasOverrides" type="button" variant="ghost" size="sm" :disabled="saving" @click="useEnvironment">
          {{ t('ai.providerDialog.reset') }}
        </Button>
        <span v-else class="hidden sm:block" aria-hidden="true" />
        <div class="flex flex-col-reverse gap-2 sm:flex-row">
          <Button type="button" variant="outline" size="sm" @click="open = false">{{ t('common.cancel') }}</Button>
          <Button type="submit" form="provider-form" size="sm" :disabled="saving || (pricesApply && !price.valid.value)">
            {{ target.kind === 'new' ? t('common.add') : t('common.save') }}
          </Button>
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

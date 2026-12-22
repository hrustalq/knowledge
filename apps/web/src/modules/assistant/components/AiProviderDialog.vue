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
 * shows what is inherited. An untouched endpoint stays out of the patch.
 *
 * It saves on its own rather than through the page's Save bar, as profiles always
 * have, so a provider is one act wherever it sits in the list.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import { PROVIDER_DEFAULTS } from '@knowledge/contracts'
import type { AiDiscoveredModel, AiProvider, AiProviderKind, AiSettingsResponse } from '@knowledge/contracts'
import { blankToNull } from '@knowledge/utils/blank-to-null'
import { useApiMutation } from '@/shared/api/queries'
import { api } from '@/shared/api/client'
import { errorMessage } from '@/shared/api/errors'
import { getWorkspaceId } from '@/shared/api/api'
import { ChevronsUpDown } from 'lucide-vue-next'
import { Combobox } from '@knowledge/ui/combobox'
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
  replaceKey: false,
}
const form = ref({ ...EMPTY_FORM })
const initial = ref({ ...EMPTY_FORM })

function reset() {
  clearDiscovered()
  const s = props.settings
  const p = profile.value
  if (p) {
    form.value = { ...EMPTY_FORM, name: p.name, provider: p.provider, baseUrl: p.baseUrl ?? '' }
  } else if (isDefault.value) {
    form.value = {
      ...EMPTY_FORM,
      provider: s.provider,
      baseUrl: s.sources.baseUrl === 'db' ? s.baseUrl : '',
      model: s.sources.model === 'db' ? s.model : '',
    }
  } else {
    const kind = EMPTY_FORM.provider
    form.value = {
      ...EMPTY_FORM,
      makeDefault: noDefaultYet(s),
      baseUrl: PROVIDER_DEFAULTS[kind]?.baseUrl ?? '',
      model: PROVIDER_DEFAULTS[kind]?.model ?? '',
    }
  }
  initial.value = { ...form.value }
  price.load(isDefault.value ? s : undefined)
  initialPrice.value = { ...price.form }
}

watch(open, (isOpen) => {
  if (isOpen) reset()
  else {
    clearDiscovered()
    form.value.apiKey = ''
  }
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

const initialPrice = ref({ ...price.form })
const priceChanged = computed(() => JSON.stringify(price.form) !== JSON.stringify(initialPrice.value))
defineExpose({
  dirty: computed(() => open.value && (priceChanged.value || JSON.stringify(form.value) !== JSON.stringify(initial.value))),
})

const pricesApply = computed(() => isDefault.value || (props.target.kind === 'new' && form.value.model.trim() !== ''))

// Fetch using the saved default or the connection as typed.

const discovering = ref(false)
const submitDisabled = computed(() => {
  const missing = !off.value && (isDefault.value || form.value.makeDefault) && !price.model()
  return saving.value || discovering.value || missing || (pricesApply.value && !price.valid.value)
})
const discoverError = ref<string | null>(null)
const discovered = ref<AiDiscoveredModel[]>([])
const manual = ref(false)
const options = computed(() => discovered.value.map(({ code, name }) => ({
  value: code,
  label: name && name !== code ? `${code} · ${name}` : code,
})))
const selected = computed(() => discovered.value.find(row => row.code === price.model()))
const providerChanged = computed(() => form.value.provider !== initial.value.provider)
// The resolver strips one trailing slash. Entering the same URL with it
// should not count as a move either.
const urlChanged = computed(() => form.value.baseUrl.trim().replace(/\/$/, '') !== initial.value.baseUrl)
const endpointChanged = computed(() => providerChanged.value || urlChanged.value)
const typedKey = computed(() => blankToNull(form.value.apiKey))

let request: AbortController | undefined
function clearDiscovered() {
  request?.abort()
  discovering.value = false
  discoverError.value = null
  discovered.value = []
  manual.value = false
}

onBeforeUnmount(clearDiscovered)
watch([() => form.value.provider, () => form.value.baseUrl, typedKey, () => form.value.clearKey], clearDiscovered)

// Keep a price tied to its connection and model, including an inherited model.
// A partial quote stays editable. Never carry one model's price to another.
watch([selected, price.model, () => form.value.provider, () => form.value.baseUrl], ([row, model], [previous, oldModel]) => {
  const quote = row && discoveredPrice(row)
  if (quote) price.load(quote)
  else if (previous || !row || model !== oldModel) {
    price.load(isDefault.value && !endpointChanged.value && model === props.settings.model ? props.settings : undefined)
  }
})

async function fetchModels() {
  clearDiscovered()
  request = new AbortController()
  const { signal } = request
  discovering.value = true
  const saved = isDefault.value && !endpointChanged.value && !typedKey.value && !form.value.clearKey
  try {
    // Only the saved target can use its stored key. A draft can send just
    // what was typed, even when the new URL looks like the saved one.
    const result = await api.post('/v1/ai/models/discover', {
      signal,
      body: saved ? { workspaceId } : {
        workspaceId,
        provider: form.value.provider as AiProviderKind,
        baseUrl: blankToNull(form.value.baseUrl) ?? inheritedBaseUrl.value,
        apiKey: typedKey.value,
      },
    })
    if (signal.aborted) return
    if (!result.ok) discoverError.value = result.error ?? t('ai.models.fetchFailed')
    else if (!result.models.length) discoverError.value = t('ai.models.fetchEmpty')
    else discovered.value = result.models
  } catch (e) {
    if (!signal.aborted) discoverError.value = errorMessage(e, t)
  } finally {
    if (!signal.aborted) discovering.value = false
  }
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

const protectKey = computed(() => isDefault.value && (props.settings.hasApiKey || props.settings.apiKeyUnreadable))
const keyField = computed(() => {
  if (form.value.clearKey) return { apiKey: null }
  if (!typedKey.value || (protectKey.value && !form.value.replaceKey)) return {}
  return { apiKey: typedKey.value }
})

async function submit() {
  if (submitDisabled.value) return
  const f = form.value
  try {
    if (isDefault.value) {
      const disabling = off.value && providerChanged.value
      await saveSettings.mutateAsync({
        body: {
          workspaceId,
          // The API normalizes URLs on read and drops the key on endpoint
          // changes. Never round-trip an untouched URL or inherited provider.
          ...(providerChanged.value && { provider: f.provider }),
          ...((urlChanged.value || disabling) && { baseUrl: off.value ? null : blankToNull(f.baseUrl) }),
          ...((f.model !== initial.value.model || disabling) && { model: off.value ? null : blankToNull(f.model) }),
          ...(priceChanged.value && price.prices.value),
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

        <label class="block space-y-1.5">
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
            <label :for="protectKey && !form.replaceKey && !form.clearKey ? undefined : 'provider-key'" class="text-muted-foreground block text-xs font-medium">{{ t('ai.apiKey') }}</label>
            <div class="flex items-center gap-2">
              <Button
                v-if="protectKey && !form.replaceKey && !form.clearKey && settings.canStoreSecrets"
                type="button"
                variant="outline"
                size="sm"
                @click="form.replaceKey = true"
              >
                {{ t('ai.providerDialog.replaceKey') }}
              </Button>
              <Input
                v-else
                id="provider-key"
                v-model="form.apiKey"
                type="password"
                autocomplete="new-password"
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
                  form.replaceKey = false;
                  form.apiKey = ''
                "
              >
                {{ form.clearKey ? t('ai.keep') : t('common.clear') }}
              </Button>
            </div>
            <p v-if="!settings.canStoreSecrets" class="text-muted-foreground text-xs">{{ t('ai.noSecretKey') }}</p>
            <p v-else-if="isDefault && storedKeyHint && endpointChanged && !typedKey && !form.clearKey" role="status" class="text-destructive text-xs">
              {{ t('ai.providerDialog.endpointChange') }}
            </p>
            <p v-else-if="protectKey && !form.replaceKey && !form.clearKey" class="text-muted-foreground text-xs">{{ keyPlaceholder }}</p>
            <p v-else-if="storedKeyHint && !form.clearKey" class="text-muted-foreground text-xs">{{ t('ai.leaveEmptyToKeep') }}</p>
          </div>

          <div v-if="!profile" class="space-y-1.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <label :for="options.length && !manual ? undefined : 'provider-model'" class="text-muted-foreground text-xs font-medium">{{ t('ai.model') }}</label>
              <Button type="button" variant="ghost" size="sm" :disabled="discovering" :aria-busy="discovering" @click="fetchModels">
                {{ discovering ? t('ai.models.fetching') : t('ai.providerDialog.fetchPrices') }}
              </Button>
            </div>
            <Combobox
              v-if="options.length && !manual"
              v-model="form.model"
              :options="options"
              :label="t('ai.model')"
              :search-placeholder="t('ai.models.filter')"
              :create-label="t('ai.models.addByCode')"
              @create="manual = true"
            >
              <template #trigger>
                <span class="border-input group-focus-visible/trigger:ring-ring flex h-9 items-center justify-between gap-2 rounded-md border px-3 text-sm group-focus-visible/trigger:ring-2">
                  <span class="truncate">{{ price.model() || t('ai.providerDialog.modelId') }}</span>
                  <ChevronsUpDown class="size-4 shrink-0" aria-hidden="true" />
                </span>
              </template>
            </Combobox>
            <Input
              v-else
              id="provider-model"
              v-model="form.model"
              :required="isDefault ? !inheritedModel : form.makeDefault"
              :placeholder="inheritedModel ?? t('ai.providerDialog.modelId')"
            />
            <p v-if="discoverError" role="alert" class="space-y-1 text-xs">
              <span class="block">{{ t('ai.providerDialog.fetchRefused') }}</span>
              <span class="text-destructive block break-words">{{ discoverError }}</span>
            </p>
          </div>

          <p v-if="isDefault && selected && hasDiscoveredPrice(selected)" role="status" class="text-sm tabular-nums">
            {{ discoveredPriceText(selected) }}
          </p>
          <AiPriceFields v-else-if="pricesApply" :price="price" />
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
          <Button type="submit" form="provider-form" size="sm" :disabled="submitDisabled">
            {{ target.kind === 'new' ? t('common.add') : t('common.save') }}
          </Button>
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
/**
 * The wizard's per-component scope question (#1782): `--mcp`, `--hooks` and
 * `--skills`, each global or project. A scope the chosen harnesses refuse is
 * disabled with the descriptor's reason (Codex has no global hooks, Gemini CLI
 * has no project skills, …); a component no harness takes at all is skipped.
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { COMPONENT_PARTS, scopeCheck, type ComponentPart, type HarnessScope, type McpClientGuide, type Os } from '@/entities/access'
import ChoiceCards, { type Choice } from './ChoiceCards.vue'

const props = defineProps<{
  clients: McpClientGuide[]
  os: Os
  scopes: Record<ComponentPart, HarnessScope | null>
}>()
const emit = defineEmits<{ pick: [part: ComponentPart, scope: HarnessScope] }>()
const { t } = useI18n()

const harnessIds = computed(() => props.clients.map((c) => c.id))
const names = computed(() => new Map(props.clients.map((c) => [c.id, c.name])))

function options(part: ComponentPart): Choice<HarnessScope>[] {
  return (['global', 'project'] as const).map((scope) => {
    const check = scopeCheck(part, scope, harnessIds.value, props.os)
    if (!check.supported) {
      return {
        value: scope,
        label: t(`connect.wizard.scopes.scope.${scope}.label`),
        hint: t(`connect.wizard.scopes.reasons.${check.reason}`, { harness: names.value.get(check.harness) ?? check.harness }),
        disabled: true,
      }
    }
    const paths = [...new Set(check.paths)].join(' · ')
    return {
      value: scope,
      label: t(`connect.wizard.scopes.scope.${scope}.label`),
      hint: paths || t(`connect.wizard.scopes.scope.${scope}.hint`),
    }
  })
}

function pick(part: ComponentPart, scope: HarnessScope) {
  emit('pick', part, scope)
}
</script>

<template>
  <div class="grid min-w-0 gap-6">
    <section v-for="part in COMPONENT_PARTS" :key="part" class="grid min-w-0 gap-2">
      <p class="kn-measure text-xs leading-relaxed text-muted-foreground">{{ t(`connect.wizard.scopes.parts.${part}.hint`) }}</p>
      <ChoiceCards
        :model-value="props.scopes[part]"
        :name="`kn-wiz-scope-${part}`"
        compact
        :legend="t(`connect.wizard.scopes.parts.${part}.label`)"
        :options="options(part)"
        @update:model-value="pick(part, $event as HarnessScope)"
      />
      <p v-if="props.scopes[part] === null" class="text-caption text-muted-foreground">
        {{ t('connect.wizard.scopes.skipped', { part: t(`connect.wizard.scopes.parts.${part}.label`) }) }}
      </p>
    </section>
  </div>
</template>

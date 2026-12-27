<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@knowledge/ui/button'
import { setThemePreference, useThemePreference } from '@/shared/utils/theme'
import { useSetupDisplay, type SetupDisplay } from '../model/use-setup-display'
import SetupGuidance from './SetupGuidance.vue'

const props = defineProps<{ display: SetupDisplay }>()
const { t } = useI18n({ useScope: 'parent' })
const { spacing, guidance } = useSetupDisplay()
const theme = useThemePreference()
const current = ref<HTMLElement>()
const device = ref<HTMLElement>()
const offer = computed(() => !!theme.value && !!props.display.theme && theme.value !== props.display.theme)
const instructions = computed(() => {
  const lines: string[] = []
  if (props.display.density || props.display.guidance) lines.push(t('setupDisplay.scope'))
  if (props.display.theme) lines.push(t('setupDisplay.device'))
  lines.push(t('setupDisplay.results'))
  return lines
})

function applyTheme() {
  if (props.display.theme) setThemePreference(props.display.theme)
}

// A replay can offer a different theme, never select it. Move focus before
// removing the recovery button, including after a change in another tab.
watch(offer, visible => {
  if (!visible && device.value?.contains(document.activeElement)) current.value?.focus()
})
</script>

<template>
  <div v-if="display.theme || display.density || display.guidance" class="grid min-w-0" :class="spacing.grid">
    <h4 class="font-medium">{{ t('setupDisplay.saved') }}</h4>
    <dl class="grid" :class="spacing.grid">
      <div v-if="display.theme" class="flex flex-wrap justify-between gap-x-3">
        <dt>{{ t('profileSettings.theme.title') }}</dt>
        <dd class="font-medium">{{ t(`profileSettings.theme.${display.theme}`) }}</dd>
      </div>
      <div v-if="display.density" class="flex flex-wrap justify-between gap-x-3">
        <dt>{{ t('setupDisplay.density') }}</dt>
        <dd class="font-medium">{{ t(`setupDisplay.${display.density}`) }}</dd>
      </div>
      <div v-if="display.guidance" class="flex flex-wrap justify-between gap-x-3">
        <dt>{{ t('setupDisplay.guidance') }}</dt>
        <dd class="font-medium">{{ t(`setupDisplay.${display.guidance}`) }}</dd>
      </div>
    </dl>
    <div v-if="display.theme && theme" ref="device" class="space-y-2">
      <p ref="current" role="status" tabindex="-1" class="rounded-sm focus:outline-2 focus:outline-offset-2 focus:outline-ring">
        {{ t('setupDisplay.current', { theme: t(`profileSettings.theme.${theme}`) }) }}
      </p>
      <Button
        v-if="offer" type="button" variant="outline" class="h-auto min-h-11 max-w-full whitespace-normal"
        @click="applyTheme"
      >
        {{ t('setupDisplay.apply', { theme: t(`profileSettings.theme.${display.theme}`) }) }}
      </Button>
    </div>
    <SetupGuidance :mode="guidance" :steps="instructions" :hint="instructions[0]" />
  </div>
</template>

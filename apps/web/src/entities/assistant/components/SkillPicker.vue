<script setup lang="ts">
// Applies project and workspace skills to the next turn. Skills also join a turn on their
// own when a trigger word matches, so this is the override for "use this one
// even though I did not say the magic word" — hence the hint in the footer.
import { useI18n } from 'vue-i18n'
import { Sparkles } from 'lucide-vue-next'
import type { AiSkillSummary } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { Checkbox } from '@knowledge/ui/checkbox'
import { ResponsivePopover } from '@knowledge/ui/popover'

const { t } = useI18n()

const selected = defineModel<string[]>({ default: () => [] })

defineProps<{ skills: AiSkillSummary[] }>()

function toggle(id: string, on: boolean) {
  selected.value = on ? [...new Set([...selected.value, id])] : selected.value.filter((s) => s !== id)
}
</script>

<template>
  <!-- A popover, not a dropdown menu: this is a multi-select that stays open
       while you tick rows, and a menu's items are meant to be chosen and
       dismissed. On a phone the same list arrives as a bottom sheet. -->
  <ResponsivePopover
    v-if="skills.length > 0"
    :title="t('chat.applySkills')"
    :description="t('chat.skillsAutoApply')"
    panel-class="w-72 p-2"
  >
    <template #trigger>
      <Button
        variant="ghost"
        size="sm"
        type="button"
        class="gap-1.5"
        :class="selected.length > 0 && 'text-primary'"
        :aria-label="t('chat.applySkillsToMessage')"
      >
        <Sparkles class="size-4" />
        <span v-if="selected.length > 0" class="text-xs tabular-nums">{{ selected.length }}</span>
      </Button>
    </template>

    <template #default="{ compact }">
      <p v-if="!compact" class="text-muted-foreground px-1 pb-1.5 text-xs font-medium">{{ t('chat.applySkills') }}</p>
      <label
        v-for="skill in skills"
        :key="skill.id"
        class="hover:bg-accent flex cursor-pointer items-start gap-2 rounded-sm p-2 sm:p-1.5"
      >
        <Checkbox
          :model-value="selected.includes(skill.id)"
          @update:model-value="toggle(skill.id, $event === true)"
        />
        <span class="min-w-0">
          <span class="block text-sm">{{ skill.name }}</span>
          <span v-if="skill.description" class="text-muted-foreground block text-xs">{{ skill.description }}</span>
        </span>
      </label>
      <p v-if="!compact" class="text-muted-foreground border-t px-1 pt-1.5 text-xs">
        {{ t('chat.skillsAutoApply') }}
      </p>
    </template>
  </ResponsivePopover>
</template>

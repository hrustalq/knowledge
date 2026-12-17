<script setup lang="ts">
import { useId } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { ArrowUpRight, EyeOff, RectangleHorizontal, RectangleVertical, Square } from 'lucide-vue-next'
import { HOME_SIZES, type HomeSize, type HomeWidget } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'

defineProps<{
  widget: HomeWidget
  title: string
  size: HomeSize
  editing: boolean
  selected: boolean
  target: boolean
  link?: { to: string; label: string }
}>()
defineEmits<{ resize: [size: HomeSize]; hide: [] }>()
const { t } = useI18n()
const heading = useId()
const shapes = { compact: Square, wide: RectangleHorizontal, tall: RectangleVertical }
</script>

<template>
  <section
    :aria-labelledby="heading"
    :data-home-widget="widget"
    :data-size="size"
    class="home-widget @container flex min-h-0 min-w-0 flex-col rounded-xl border bg-card text-card-foreground"
    :class="{
      'border-primary ring-2 ring-primary': selected || target,
      'opacity-65': selected,
      'bg-accent': target,
    }"
  >
    <header class="flex min-h-12 shrink-0 items-center gap-2 px-4 py-2">
      <slot v-if="editing" name="grip" />
      <h2 :id="heading" class="min-w-0 flex-1 font-display text-base font-semibold leading-snug tracking-tight">
        {{ title }}
      </h2>
      <Button v-if="editing" variant="ghost" size="icon-sm" :aria-label="t('home.customize.hideNamed', { name: title })" @click="$emit('hide')">
        <EyeOff aria-hidden="true" />
      </Button>
      <template v-else>
        <RouterLink
          v-if="link"
          :to="link.to"
          class="flex shrink-0 items-center gap-1 rounded-sm py-1 text-xs text-muted-foreground outline-none hover:text-primary hover:underline focus-visible:ring-3 focus-visible:ring-ring"
        >
          {{ t(link.label) }} <ArrowUpRight class="size-3.5" aria-hidden="true" />
        </RouterLink>
      </template>
    </header>
    <div v-if="editing" role="group" :aria-label="t('home.customize.size', { name: title })" class="flex flex-wrap gap-1 px-3 pb-2">
      <Button
        v-for="mode in HOME_SIZES"
        :key="mode"
        size="sm"
        variant="ghost"
        class="gap-1 px-2 text-xs has-[>svg]:px-2"
        :class="size === mode ? 'bg-accent text-accent-foreground' : 'text-muted-foreground'"
        :aria-pressed="size === mode"
        @click="$emit('resize', mode)"
      >
        <component :is="shapes[mode]" class="size-3.5" aria-hidden="true" />
        {{ t(`home.customize.${mode}`) }}
      </Button>
    </div>
    <div class="quiet-scroll min-h-0 flex-1 overflow-auto rounded-b-xl border-t">
      <div class="h-full" :inert="editing" :class="editing ? 'opacity-80' : ''">
        <slot />
      </div>
    </div>
  </section>
</template>

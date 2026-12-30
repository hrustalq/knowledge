<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Ban } from 'lucide-vue-next'
import type { BoardTaskInfo } from '@knowledge/contracts'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@knowledge/ui/tooltip'

const props = defineProps<{ task: BoardTaskInfo; byId: Map<number, BoardTaskInfo> }>()
const { t } = useI18n()
const open = computed(() => props.task.blockedBy.map(id => props.byId.get(id))
  .filter((task): task is BoardTaskInfo => !!task && task.status !== 'done'))
</script>

<template>
  <TooltipProvider v-if="open.length" :delay-duration="200">
    <Tooltip>
      <TooltipTrigger as-child>
        <span class="-my-1 inline-flex size-6 shrink-0 items-center justify-center text-destructive" data-blocked>
          <Ban class="size-4" aria-hidden="true" />
          <span class="sr-only">{{ t('board.blockedBy') }} {{ open.map(x => '#' + x.id + ' ' + x.title).join(', ') }}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent class="max-h-64 max-w-[min(21rem,85vw)] space-y-1 overflow-y-auto text-left [overflow-wrap:anywhere]">
        <p class="font-semibold">{{ t('board.blockedBy') }}</p>
        <p v-for="item in open" :key="item.id">#{{ item.id }} · {{ item.title }} · {{ t(`board.statuses.${item.status}`) }}</p>
      </TooltipContent>
    </Tooltip>
  </TooltipProvider>
</template>

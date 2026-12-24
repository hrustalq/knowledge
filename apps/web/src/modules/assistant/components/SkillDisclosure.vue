<script setup lang="ts">
import { ref } from 'vue'
import { ChevronDown } from 'lucide-vue-next'
import { Button } from '@knowledge/ui/button'
import { Collapse } from '@knowledge/ui/collapse'

const props = defineProps<{ defaultOpen?: boolean }>()
const emit = defineEmits<{ toggle: [open: boolean] }>()
const open = ref(props.defaultOpen ?? false)
function toggle() {
  open.value = !open.value
  emit('toggle', open.value)
}
</script>

<template>
  <div>
    <Button type="button" variant="ghost" size="sm" class="h-auto min-h-8 max-w-full whitespace-normal text-left" :aria-expanded="open" @click="toggle">
      <ChevronDown :class="{ '-rotate-90': !open }" aria-hidden="true" />
      <span><slot name="title" /></span>
    </Button>
    <Collapse :open="open"><slot /></Collapse>
  </div>
</template>

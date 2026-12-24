<script setup lang="ts">
import { computed, ref } from 'vue'
import { ChevronRight, FileCode, FileImage, FileText, Folder, FolderOpen } from 'lucide-vue-next'
import type { SkillFileDescriptor } from '@knowledge/contracts'
import { Button } from '@knowledge/ui/button'
import { plain } from '../lib/skill-management'

const props = defineProps<{ files: SkillFileDescriptor[]; selected?: number }>()
defineEmits<{ select: [index: number] }>()

interface FolderNode {
  folders: Map<string, FolderNode>
  files: number[]
}

function folder(): FolderNode {
  return { folders: new Map(), files: [] }
}

// Display paths may be redacted and collide. Only the original index identifies a file.
const paths = computed(() => props.files.map(file => plain(file.path)))
const root = computed(() => {
  const tree = folder()
  paths.value.forEach((path, index) => {
    let parent = tree
    for (const part of path.split('/').slice(0, -1)) {
      const child = parent.folders.get(part) ?? folder()
      parent.folders.set(part, child)
      parent = child
    }
    parent.files.push(index)
  })
  return tree
})

const collapsed = ref(new Set<string>())
function toggle(path: string) {
  if (!collapsed.value.delete(path)) collapsed.value.add(path)
}

interface Row {
  name: string
  path: string
  depth: number
  index?: number
}
const rows = computed(() => {
  const result: Row[] = []
  function visit(parent: FolderNode, prefix: string, depth: number) {
    for (const [name, child] of parent.folders) {
      const path = prefix + name + '/'
      result.push({ name, path, depth })
      if (!collapsed.value.has(path)) visit(child, path, depth + 1)
    }
    for (const index of parent.files) {
      const path = paths.value[index]!
      const row = { index, path, depth, name: path.slice(prefix.length) }
      if (path === 'SKILL.md') result.unshift(row)
      else result.push(row)
    }
  }
  visit(root.value, '', 0)
  return result
})

function icon(index: number) {
  const kind = props.files[index]?.kind
  if (kind === 'script' || kind === 'agent-config') return FileCode
  if (kind === 'asset') return FileImage
  return FileText
}

function navigate(event: KeyboardEvent, position: number, row: Row) {
  const button = event.currentTarget as HTMLButtonElement
  const buttons = button.parentElement!.children
  let next = position
  switch (event.key) {
    case 'ArrowDown': next++; break
    case 'ArrowUp': next--; break
    case 'Home': next = 0; break
    case 'End': next = buttons.length - 1; break
    case 'ArrowRight':
      if (row.index !== undefined) return
      if (collapsed.value.has(row.path)) toggle(row.path)
      else next++
      break
    case 'ArrowLeft':
      if (row.index === undefined && !collapsed.value.has(row.path)) toggle(row.path)
      else if (row.depth) {
        while (next > 0 && rows.value[next]!.depth >= row.depth) next--
      }
      break
    default: return
  }
  event.preventDefault()
  const target = buttons[next] as HTMLButtonElement | undefined
  target?.focus()
}
</script>

<template>
  <div class="p-1">
    <Button variant="ghost" size="sm" v-for="(row, position) in rows" :key="row.index ?? row.path" type="button"
      class="relative h-auto min-h-8 w-full justify-start gap-1.5 px-2 text-left text-ui font-normal aria-pressed:bg-primary/10 aria-pressed:font-medium aria-pressed:text-primary pointer-coarse:min-h-11"
      :style="{ paddingInlineStart: (Math.min(row.depth, 8) * 13 + 8) + 'px' }"
      :aria-label="row.index === undefined ? row.name : row.path" :title="row.path"
      :aria-expanded="row.index === undefined ? !collapsed.has(row.path) : undefined"
      :aria-pressed="row.index !== undefined ? selected === row.index : undefined"
      @keydown="navigate($event, position, row)"
      @click="row.index === undefined ? toggle(row.path) : $emit('select', row.index)">
      <span v-for="level in Math.min(row.depth, 8)" :key="level" aria-hidden="true"
        class="pointer-events-none absolute inset-y-0 border-l" :style="{ left: (level * 13 + 2) + 'px' }" />
      <template v-if="row.index === undefined">
        <ChevronRight aria-hidden="true" class="size-3.5 shrink-0 text-muted-foreground" :class="{ 'rotate-90': !collapsed.has(row.path) }" />
        <component :is="collapsed.has(row.path) ? Folder : FolderOpen" aria-hidden="true" class="size-4 shrink-0 text-muted-foreground" />
      </template>
      <component :is="icon(row.index)" v-else aria-hidden="true" class="ml-5 size-4 shrink-0" :class="{ 'text-muted-foreground': selected !== row.index }" />
      <span class="truncate">{{ row.name }}</span>
    </Button>
  </div>
</template>

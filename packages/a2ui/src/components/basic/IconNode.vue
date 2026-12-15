<script setup lang="ts">
// The icon set an agent may name — a small, deliberate whitelist of Lucide
// icons rather than a dynamic lookup, so a surface can never pull an arbitrary
// module by name.
import { computed, type Component } from 'vue'
import {
  Activity,
  AlertTriangle,
  Calendar,
  Check,
  Clock,
  ExternalLink,
  FileText,
  Folder,
  Info,
  Link,
  List,
  Network,
  Plus,
  Search,
  Sparkles,
  Star,
  Tag,
  User,
  X,
} from 'lucide-vue-next'

const props = defineProps<{ name?: unknown }>()

const ICONS: Record<string, Component> = {
  activity: Activity,
  'alert-triangle': AlertTriangle,
  calendar: Calendar,
  check: Check,
  clock: Clock,
  'external-link': ExternalLink,
  'file-text': FileText,
  folder: Folder,
  info: Info,
  link: Link,
  list: List,
  network: Network,
  plus: Plus,
  search: Search,
  sparkles: Sparkles,
  star: Star,
  tag: Tag,
  user: User,
  x: X,
}

const icon = computed<Component | undefined>(() => ICONS[String(props.name ?? '')])
</script>

<template>
  <component :is="icon" v-if="icon" class="size-4 text-muted-foreground" aria-hidden="true" />
</template>

// The console's sections in rail order.
import type { Component } from 'vue'
import { Activity, Compass, Inbox, ShieldCheck, SlidersHorizontal, TriangleAlert, Users } from 'lucide-vue-next'

export const NAV_CURRENT = 'bg-primary/10 font-medium text-primary'
export const NAV_IDLE = 'text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-foreground'

export interface NavItem {
  to: string
  labelKey: string
  icon: Component
}

export const SECTION_NAV: NavItem[] = [
  { to: '/access', labelKey: 'admin.nav.access', icon: ShieldCheck },
  { to: '/onboarding/ai', labelKey: 'admin.nav.onboarding', icon: Compass },
  { to: '/requests', labelKey: 'admin.nav.requests', icon: Inbox },
  { to: '/config', labelKey: 'admin.nav.config', icon: SlidersHorizontal },
  { to: '/monitoring', labelKey: 'admin.nav.monitoring', icon: Activity },
  { to: '/users', labelKey: 'admin.nav.users', icon: Users },
  { to: '/errors', labelKey: 'admin.nav.errors', icon: TriangleAlert },
]

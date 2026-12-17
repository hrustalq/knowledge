<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { Bell, CircleCheck, GitPullRequestArrow } from 'lucide-vue-next'
import type { HomeNeedsYou } from '@knowledge/contracts'
import { relativeTime } from '@/shared/api/api'
import { useMembers } from '@/entities/person'

defineProps<{ data: HomeNeedsYou }>()
const { t } = useI18n()
const { nameOf } = useMembers()
</script>

<template>
  <div class="grid min-h-full divide-y" :class="data.reviews ? '@lg:grid-cols-2 @lg:divide-x @lg:divide-y-0' : ''">
    <section v-if="data.reviews" class="min-w-0 px-4 py-3">
      <h3>
        <RouterLink to="/merge-requests" class="flex items-center gap-2 rounded-sm text-sm font-medium text-primary outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring">
          <GitPullRequestArrow class="size-4" aria-hidden="true" />
          {{ t('home.needsYou.reviews') }}
          <span class="ml-auto tabular-nums">{{ data.reviewCount }}</span>
        </RouterLink>
      </h3>
      <ul v-if="data.reviews.length" class="mt-1 divide-y">
        <li v-for="mr in data.reviews" :key="mr.id">
          <RouterLink :to="`/merge-requests/${mr.id}`" class="group block rounded-sm py-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring">
            <span class="line-clamp-2 break-words font-medium group-hover:underline">{{ mr.title }}</span>
            <span class="mt-0.5 flex gap-2 text-xs text-muted-foreground">
              <span class="truncate">{{ nameOf(mr.authorId) }}</span>
              <time :datetime="mr.createdAt" data-allow-mismatch="text" class="ml-auto shrink-0">{{ relativeTime(mr.createdAt) }}</time>
            </span>
          </RouterLink>
        </li>
      </ul>
      <p v-else class="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
        <CircleCheck class="size-4" aria-hidden="true" />{{ t('home.needsYou.noReviews') }}
      </p>
    </section>
    <section class="min-w-0 px-4 py-3">
      <h3>
        <RouterLink to="/notifications" class="flex items-center gap-2 rounded-sm text-sm font-medium text-primary outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring">
          <Bell class="size-4" aria-hidden="true" />
          {{ t('home.needsYou.unread') }}
          <span class="ml-auto tabular-nums">{{ data.unreadCount }}</span>
        </RouterLink>
      </h3>
      <ul v-if="data.notifications.length" class="mt-1 divide-y">
        <li v-for="n in data.notifications" :key="n.id">
          <RouterLink
            :to="n.documentId ? `/documents/${n.documentId}` : '/notifications'"
            class="group flex items-baseline gap-2 rounded-sm py-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring"
          >
            <span class="line-clamp-2 min-w-0 break-words group-hover:underline">{{ n.title ?? t('home.needsYou.untitled') }}</span>
            <time :datetime="n.createdAt" data-allow-mismatch="text" class="ml-auto shrink-0 text-xs text-muted-foreground">{{ relativeTime(n.createdAt) }}</time>
          </RouterLink>
        </li>
      </ul>
      <p v-else class="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
        <CircleCheck class="size-4" aria-hidden="true" />{{ t('home.needsYou.noUnread') }}
      </p>
    </section>
  </div>
</template>

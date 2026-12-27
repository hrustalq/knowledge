<script setup lang="ts">
// The console gate also handles a session that loses access when an
// administrator turns on mandatory email verification.
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowLeft, RotateCw } from 'lucide-vue-next'
import { Button } from '@knowledge/ui/button'
import { PageState } from '@knowledge/ui/layout'
import { useAuthStore } from '@/stores/auth'

const { t } = useI18n()
const auth = useAuthStore()
const heading = ref<HTMLElement>()
onMounted(() => heading.value?.focus())
const failed = computed(() => auth.error !== null)
const error = computed(() => auth.error ?? undefined)

function retry() {
  window.location.assign('/admin/')
}
</script>

<template>
  <div class="grid min-h-dvh place-items-center px-4 py-10">
    <section v-if="auth.verificationPending" class="w-full max-w-lg space-y-4">
      <h1 ref="heading" tabindex="-1" class="font-display text-xl font-semibold focus:outline-2 focus:outline-primary">
        {{ t('admin.access.verifyTitle') }}
      </h1>
      <p v-if="auth.verificationSaved" role="status">{{ t('admin.access.saved') }}</p>
      <p>{{ t('admin.access.verifyHint') }}</p>
      <div class="flex flex-wrap gap-2">
        <Button as="a" href="/verify-email">{{ t('admin.access.verify') }}</Button>
        <Button as="a" href="/admin/access" variant="outline">{{ t('admin.access.recheck') }}</Button>
      </div>
    </section>
    <PageState
      v-else
      class="w-full max-w-lg"
      :state="failed ? 'error' : 'forbidden'"
      :title="t(failed ? 'admin.gate.errorTitle' : 'admin.gate.forbiddenTitle')"
      :description="failed ? undefined : t('admin.gate.forbiddenDescription')"
      :error="error"
    >
      <template #actions>
        <div class="flex flex-wrap justify-center gap-2">
          <Button v-if="failed" variant="outline" @click="retry">
            <RotateCw class="size-4" aria-hidden="true" />
            {{ t('admin.gate.retry') }}
          </Button>
          <Button as="a" href="/" variant="ghost">
            <ArrowLeft class="size-4" aria-hidden="true" />
            {{ t('admin.backToApp') }}
          </Button>
        </div>
      </template>
    </PageState>
  </div>
</template>

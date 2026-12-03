<script setup lang="ts">
/**
 * Your own account: name, language, password, API key, where you are signed in.
 *
 * Four independent saves rather than one form with one Save, because these have
 * four different consequences — a rename is cosmetic, a language change reloads
 * the interface, a password change is a security event, and rotating a key
 * breaks every client using the old one. A single Save button would make them
 * look interchangeable.
 *
 * Independent saves are not four equal cards, though, which is what this page
 * used to be: a settings box for a two-button language preference carried the
 * same weight as one for a credential, and tiling them left a ragged row of
 * boxes at their own heights. They group by consequence instead — how you are
 * presented, and how you get in — and inside a group each setting is a
 * hairline-divided row: what it is and what it costs you, then the control.
 * Description-left / control-right was tried first and refused: two groups side
 * by side leave a card about 500px wide even at 1600, where an 18rem control
 * column crushes every hint into four lines. Separation is the rule and the
 * tonal step, not another container; the one thing that leads is the identity
 * lede, because it is the only element here with a face.
 *
 * Everything here acts on the caller and takes no user id; renaming somebody
 * else is a platform-admin act and lives in /settings/users.
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { toast } from 'vue-sonner'
import { KeyRound } from 'lucide-vue-next'
import { SUPPORTED_LOCALES, type Locale } from '@knowledge/contracts'
import { api } from '@/shared/api/queries'
import { clearLocale, getLocale, hasLocaleChoice, setLocale } from '@/shared/api/api'
import { getThemePreference, setThemePreference, type ThemePreference } from '@/shared/utils/theme'
import { ensureLocaleMessages } from '@/shared/i18n'
import { useAuthStore } from '@/stores/auth'
import { Button } from '@knowledge/ui/button'
import { Input } from '@knowledge/ui/input'
import { Label } from '@knowledge/ui/label'
import { UserAvatar } from '@/entities/person'
import { AvatarPicker } from '@/entities/person'
import ConnectedAccounts from '@/modules/access/components/ConnectedAccounts.vue'
import LinkedChatAccounts from '@/modules/access/components/LinkedChatAccounts.vue'
import ActiveSessions from '@/modules/access/components/ActiveSessions.vue'
import VoiceProfileSection from '@/modules/access/components/VoiceProfileSection.vue'

const i18n = useI18n()
const { t, locale } = i18n
const auth = useAuthStore()

const LOCALE_LABELS: Record<Locale, string> = { en: 'English', ru: 'Русский' }

// --- display name --------------------------------------------------------

const name = ref('')
watch(() => auth.me?.displayName, (v) => { name.value = v ?? '' }, { immediate: true })

const nameDirty = computed(
  () => name.value.trim().length > 0 && name.value.trim() !== (auth.me?.displayName ?? ''),
)
const savingName = ref(false)

async function saveName() {
  if (!nameDirty.value) return
  savingName.value = true
  try {
    const me = await api.patch('/v1/me', { body: { displayName: name.value.trim() } })
    auth.adopt(me)
    toast.success(t('profileSettings.name.saved'))
  } catch {
    toast.error(t('profileSettings.name.failed'))
  } finally {
    savingName.value = false
  }
}

// --- language ------------------------------------------------------------
// The one place to change it (#1040: the top-bar switcher is gone). Three
// writes: the cookie (or its removal), live i18n, users.locale. Automatic
// stores no choice, so the server renders by Accept-Language and this browser
// by its device language; users.locale still gets the resolved language,
// since mail and chat bots have no browser to ask.

const activeLocale = computed(() => (locale.value as Locale) ?? getLocale())
// Storage only exists in the browser: until mount, draw no language as
// automatic, so the server's frame and the first client frame agree.
const localeAutomatic = ref(false)

async function applyLocale(next: Locale) {
  if (next !== activeLocale.value) {
    await ensureLocaleMessages(i18n, next)
    locale.value = next
    if (typeof document !== 'undefined') document.documentElement.lang = next
  }
  await auth.saveLocale(next)
}

async function chooseLocale(next: Locale) {
  if (next === activeLocale.value && !localeAutomatic.value) return
  setLocale(next)
  localeAutomatic.value = false
  await applyLocale(next)
}

async function chooseAutomaticLocale() {
  if (localeAutomatic.value) return
  localeAutomatic.value = true
  await applyLocale(clearLocale())
}

// --- theme ---------------------------------------------------------------
// #1040: System follows the device (and changes with it); Light and Dark are
// stored in this browser. Read after mount, for the same reason as above.

const THEMES: ThemePreference[] = ['system', 'light', 'dark']
const theme = ref<ThemePreference | null>(null)

function chooseTheme(pref: ThemePreference) {
  theme.value = pref
  setThemePreference(pref)
}

onMounted(() => {
  localeAutomatic.value = !hasLocaleChoice()
  theme.value = getThemePreference()
})

// --- password ------------------------------------------------------------

const current = ref('')
const next = ref('')
const confirm = ref('')
const savingPassword = ref(false)

const passwordProblem = computed(() => {
  if (!next.value) return null
  if (next.value.length < 8) return t('profileSettings.password.tooShort')
  if (confirm.value && next.value !== confirm.value) return t('profileSettings.password.mismatch')
  return null
})
const canSavePassword = computed(
  () => current.value.length > 0 && next.value.length >= 8 && next.value === confirm.value,
)

async function savePassword() {
  if (!canSavePassword.value) return
  savingPassword.value = true
  try {
    await api.post('/v1/auth/change-password', {
      body: { currentPassword: current.value, newPassword: next.value },
    })
    current.value = ''
    next.value = ''
    confirm.value = ''
    toast.success(t('profileSettings.password.saved'))
  } catch {
    toast.error(t('profileSettings.password.failed'))
  } finally {
    savingPassword.value = false
  }
}

// --- api keys ------------------------------------------------------------
// Named keys live on /settings/ai/connect (docs/features/33), beside the client
// configs that use them. This row is the signpost, not a second editor: two
// places that mint keys would be two places to forget one.
</script>

<template>
  <div class="flex min-h-0 w-full min-w-0 flex-1 flex-col gap-5">
    <div>
      <h1 class="font-display text-2xl font-bold tracking-tight">{{ t('profileSettings.title') }}</h1>
      <p class="mt-1 text-sm text-muted-foreground">{{ t('profileSettings.subtitle') }}</p>
    </div>

    <!-- Two groups, side by side once the shell's own hinge opens. `items-start`
         so the shorter group ends where its content ends rather than stretching
         to match the taller one — an empty half-card would read as something
         that failed to load. -->
    <div v-if="auth.me" class="grid min-w-0 items-start gap-5 lg:grid-cols-2">
      <section class="min-w-0 rounded-xl border bg-card">
        <h2 class="border-b px-5 py-3.5 font-display text-base font-semibold tracking-tight">
          {{ t('profileSettings.groups.profile') }}
        </h2>

        <ul class="divide-y">
          <!-- The lede. Deliberately not a description/control row: it is what
               everyone else sees of you, so it is shown rather than described,
               and it gets the group's generous interval against the tighter
               rows beneath it. The face and the name preview what the row below
               is editing — `name` is bound live, so both track as you type. -->
          <li class="flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-5">
            <UserAvatar
              :user-id="auth.me.userId"
              :name="name || auth.me.displayName"
              :src="auth.me.avatarUrl"
              class="!size-12 !text-base"
            />
            <div class="min-w-0 flex-1">
              <p class="truncate font-display text-base font-semibold tracking-tight">
                {{ name || auth.me.displayName }}
              </p>
              <p class="mt-0.5 text-xs text-muted-foreground">
                {{ t('profileSettings.name.email', { email: auth.me.email }) }}
                <RouterLink to="/u" class="text-primary underline underline-offset-2">
                  {{ t('profileSettings.name.viewProfile') }}
                </RouterLink>
              </p>
            </div>
            <!-- Saves on its own, like every row here: an upload has already
                 happened by the time it returns, so pairing it with the name's
                 Save button would claim otherwise. -->
            <!-- Its own line, both branches. As a flex sibling of the name it
                 competed for the same row: in English everything fit, so the
                 name column lost the width instead of wrapping, and the person
                 whose account this is rendered as "D…". -->
            <AvatarPicker
              v-if="!auth.isDev"
              class="w-full"
              base="/v1/me"
              :has-image="auth.me.avatarUrl !== null"
              @changed="auth.reload()"
            />
            <p v-else class="w-full text-xs text-muted-foreground">{{ t('avatar.hint') }}</p>
          </li>

          <li class="px-5 py-4">
            <div class="min-w-0">
              <h3 class="text-sm font-medium">{{ t('profileSettings.name.title') }}</h3>
              <p class="mt-0.5 text-xs text-muted-foreground">{{ t('profileSettings.name.hint') }}</p>
            </div>
            <div class="mt-3 flex items-center gap-2">
              <Label for="kn-display-name" class="sr-only">{{ t('profileSettings.name.label') }}</Label>
              <Input
                id="kn-display-name"
                v-model="name"
                class="min-w-0 flex-1"
                :maxlength="120"
                :placeholder="auth.me.displayName"
                @keydown.enter="saveName"
              />
              <Button size="sm" class="shrink-0" :disabled="!nameDirty || savingName" @click="saveName">
                {{ savingName ? t('common.saving') : t('common.save') }}
              </Button>
            </div>
          </li>

          <li class="px-5 py-4">
            <div class="min-w-0">
              <h3 class="text-sm font-medium">{{ t('profileSettings.language.title') }}</h3>
              <p class="mt-0.5 text-xs text-muted-foreground">{{ t('profileSettings.language.hint') }}</p>
            </div>
            <div class="mt-3 flex flex-wrap gap-2">
              <Button
                :variant="localeAutomatic ? 'default' : 'outline'"
                size="sm"
                :aria-pressed="localeAutomatic"
                @click="chooseAutomaticLocale"
              >{{ t('profileSettings.language.automatic') }}</Button>
              <!-- A language is named in itself, never translated. -->
              <Button
                v-for="code in SUPPORTED_LOCALES"
                :key="code"
                :variant="!localeAutomatic && code === activeLocale ? 'default' : 'outline'"
                size="sm"
                :aria-pressed="!localeAutomatic && code === activeLocale"
                @click="chooseLocale(code)"
              >{{ LOCALE_LABELS[code] }}</Button>
            </div>
          </li>

          <li class="px-5 py-4">
            <div class="min-w-0">
              <h3 class="text-sm font-medium">{{ t('profileSettings.theme.title') }}</h3>
              <p class="mt-0.5 text-xs text-muted-foreground">{{ t('profileSettings.theme.hint') }}</p>
            </div>
            <div class="mt-3 flex flex-wrap gap-2">
              <Button
                v-for="pref in THEMES"
                :key="pref"
                :variant="pref === theme ? 'default' : 'outline'"
                size="sm"
                :aria-pressed="pref === theme"
                @click="chooseTheme(pref)"
              >{{ t(`profileSettings.theme.${pref}`) }}</Button>
            </div>
          </li>
        </ul>
      </section>

      <section class="min-w-0 rounded-xl border bg-card">
        <h2 class="border-b px-5 py-3.5 font-display text-base font-semibold tracking-tight">
          {{ t('profileSettings.groups.signIn') }}
        </h2>

        <ul class="divide-y">
          <li class="px-5 py-4">
            <div class="min-w-0">
              <h3 class="text-sm font-medium">{{ t('profileSettings.password.title') }}</h3>
              <p class="mt-0.5 text-xs text-muted-foreground">{{ t('profileSettings.password.hint') }}</p>
            </div>
            <div class="mt-3 grid gap-2.5">
              <div class="grid gap-1.5">
                <Label for="kn-pw-current" class="text-xs">{{ t('profileSettings.password.current') }}</Label>
                <Input id="kn-pw-current" v-model="current" type="password" autocomplete="current-password" />
              </div>
              <div class="grid gap-1.5">
                <Label for="kn-pw-next" class="text-xs">{{ t('profileSettings.password.next') }}</Label>
                <Input
                  id="kn-pw-next"
                  v-model="next"
                  type="password"
                  autocomplete="new-password"
                  :aria-invalid="passwordProblem !== null || undefined"
                  :aria-describedby="passwordProblem ? 'kn-pw-problem' : undefined"
                />
              </div>
              <div class="grid gap-1.5">
                <Label for="kn-pw-confirm" class="text-xs">{{ t('profileSettings.password.confirm') }}</Label>
                <Input
                  id="kn-pw-confirm"
                  v-model="confirm"
                  type="password"
                  autocomplete="new-password"
                  :aria-invalid="passwordProblem !== null || undefined"
                />
              </div>
              <p v-if="passwordProblem" id="kn-pw-problem" class="text-xs text-destructive">
                {{ passwordProblem }}
              </p>
              <div>
                <Button size="sm" :disabled="!canSavePassword || savingPassword" @click="savePassword">
                  {{ savingPassword ? t('common.saving') : t('profileSettings.password.submit') }}
                </Button>
              </div>
            </div>
          </li>

          <li class="px-5 py-4">
            <div class="min-w-0">
              <h3 class="text-sm font-medium">{{ t('profileSettings.apiKey.title') }}</h3>
              <p class="mt-0.5 text-xs text-muted-foreground">{{ t('profileSettings.apiKey.hint') }}</p>
            </div>
            <div class="mt-3 flex flex-wrap items-center gap-2">
              <span class="flex min-w-0 flex-1 items-start gap-2 text-xs text-muted-foreground">
                <KeyRound class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span class="min-w-0">{{ auth.me.mode === 'dev'
                  ? t('profileSettings.apiKey.devMode')
                  : t('profileSettings.apiKey.status') }}</span>
              </span>
              <Button as-child variant="outline" size="sm" class="shrink-0">
                <RouterLink to="/settings/ai/connect">{{ t('profileSettings.apiKey.manage') }}</RouterLink>
              </Button>
            </div>
          </li>

          <li class="px-5 py-4">
            <ConnectedAccounts />
          </li>

          <li class="px-5 py-4">
            <LinkedChatAccounts />
          </li>

          <!-- Only a login session has sessions to list: an API key or the
               dev principal has no users row behind it to sign out. -->
          <li v-if="auth.me.mode === 'session'" class="px-5 py-4">
            <ActiveSessions />
          </li>
        </ul>
      </section>
    </div>

    <!-- A third consequence, below both groups and full width: a biometric
         consent belongs to neither "Profile" nor "Signing in", and the card
         hides itself when the workspace or the server does not offer it. -->
    <VoiceProfileSection />
  </div>
</template>

import { createRootLogger, envLogLevel } from '@knowledge/observability'

// Vue's compile-time flags. The SSR bundles leave `vue-i18n` external, so
// Node loads its esm build unreplaced, and its plugin install() reads
// `__VUE_PROD_DEVTOOLS__` whenever NODE_ENV is production. Nothing defines it
// under plain Node unless some other module happens to first: a member-app
// render did, so a public page rendered first after boot threw inside the
// async install(), and the unhandled rejection killed the process.
globalThis.__VUE_PROD_DEVTOOLS__ ??= false

// The same logger apps/api runs, so an SSR render and the API request it makes
// land in one stream under one trace id. This process previously wrote nothing
// but bare console.log, which made an SSR failure unattributable to the page
// that caused it.
export const logger = createRootLogger({ service: 'web-ssr', level: envLogLevel() })

// A page that fires a request without awaiting it (`void store.fetchX()` in an
// immediate watcher) runs that request during SSR too, and a refusal there is
// an unhandled rejection — which Node answers by killing the process, and
// every render with it. An API refusal (a 4xx — say a workspace that enforces
// SSO answering a password session, #75) is data about one request, not about
// this process: log it and carry on; the browser repeats the request after
// hydration and handles it (shared/api/reauth.ts). Anything else is a real bug and
// still crashes, as Node intends.
process.on('unhandledRejection', (reason) => {
  const status = typeof reason === 'object' && reason !== null ? reason.status : undefined
  if (typeof status === 'number' && status >= 400 && status < 500) {
    logger.warn({ msg: 'unawaited API request refused during SSR', status, err: reason })
    return
  }
  throw reason
})

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { DEFAULT_EMBED_MAX_ITEMS } from '@knowledge/contracts/embeds';

/**
 * An env flag, spelled out.
 *
 * NOT `z.coerce.boolean()`: that is `Boolean(input)`, and every value here
 * arrives from a .env file as a string, so `FLAG=false` coerced to **true**.
 * The three `*_ALLOW_PRIVATE_URLS` SSRF guards and `AGENT_SCHEDULE_ENABLED`
 * all ship `=false` in .env.example, so copying it armed exactly what it
 * looked like it was disarming.
 *
 * An unrecognised spelling fails boot rather than picking a side — the same
 * fail-fast contract as the rest of this schema. Guessing is how the bug got
 * here in the first place.
 */
const boolish = (fallback: boolean) =>
  z
    .union([
      z.boolean(),
      z.enum(['true', '1', 'yes', 'on']).transform(() => true),
      z.enum(['false', '0', 'no', 'off']).transform(() => false),
    ])
    .default(fallback);

export const envSchema = z.object({
  /**
   * The default is `development`, so the production refusals in `validateEnv`
   * (#1093) hang on this line. Dockerfile.api and Dockerfile.web pin
   * `ENV NODE_ENV=production` in the image, so a deployment whose env lost the
   * line still runs as production (#1143).
   */
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),

  /**
   * Max size of a JSON/urlencoded request body.
   *
   * Express's own default is 100 kB, which this app silently inherited: a
   * pasted page, a long comment or an import submit died inside body-parser as
   * an untranslated 500 that never mentioned size. Sits above the DTO
   * @MaxLength caps on purpose, so oversize arrives as a translated
   * VALIDATION_FAILED and 413 stays a pure safety net.
   *
   * Note the units differ: @MaxLength counts UTF-16 code units, this counts
   * BYTES, and Cyrillic is 2 bytes/UTF-8 — never derive one from the other as
   * if 1 char = 1 byte. Must keep a default: generate-openapi.main.ts runs this
   * schema with no infra. Accepts anything `bytes` parses ('2mb', '512kb').
   */
  HTTP_BODY_LIMIT: z.string().min(1).default('2mb'),

  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),

  S3_ENDPOINT: z.string().min(1),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  S3_FORCE_PATH_STYLE: boolish(true),
  /**
   * Origin the browser reaches object storage at, when it differs from
   * S3_ENDPOINT (#144). Production talks to `http://minio:9000` over the Docker
   * network, a host no browser can resolve; presigned URLs are signed for this
   * origin instead, and the reverse proxy routes `/${S3_BUCKET}/*` to MinIO.
   * Empty = presign against S3_ENDPOINT, which is right whenever the API and the
   * browser share one (dev: http://localhost:9000).
   */
  S3_PUBLIC_ENDPOINT: z.string().optional().default(''),

  ARCADE_URL: z.string().min(1),
  ARCADE_DB: z.string().min(1),
  ARCADE_USER: z.string().min(1),
  ARCADE_PASSWORD: z.string().min(1),
  /**
   * #1704: the only opt-in that lets a process drop and rebuild a vector index
   * whose stored dimension differs from the configured one. Off by default: a
   * mismatch fails the worker's boot instead, the index untouched — the
   * existing index wins, the config is a claim. Setting it destroys the serving
   * index: every vector search falls back to the scan until the corpus is
   * re-embedded at the new dimension. One flag for the four text types;
   * `VoiceProfile` (a code constant, #1403) never consults it.
   */
  ARCADE_VECTOR_REBUILD: boolish(false),

  EMBEDDINGS_PROVIDER: z.enum(['stub', 'openai-compatible']).default('stub'),
  EMBEDDINGS_BASE_URL: z.string().optional().default(''),
  EMBEDDINGS_MODEL: z.string().optional().default(''),
  EMBEDDINGS_API_KEY: z.string().optional().default(''),
  EMBEDDINGS_DIM: z.coerce.number().default(384),

  /** Phase 4 LLM relation extraction — 'none' keeps the pipeline dependency-free. */
  EXTRACTOR_PROVIDER: z.enum(['none', 'openai-compatible']).default('none'),
  EXTRACTOR_BASE_URL: z.string().optional().default(''),
  EXTRACTOR_MODEL: z.string().optional().default(''),
  EXTRACTOR_API_KEY: z.string().optional().default(''),
  EXTRACTOR_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.5),
  EXTRACTOR_MAX_CHUNKS: z.coerce.number().int().positive().default(20),

  /** Phase 5 auth: 'none' = dev principal with full access (Phase 0-4 flows keep working); 'api-key' = Bearer auth (kn_ API keys AND ks_ login session tokens). */
  AUTH_MODE: z.enum(['none', 'api-key']).default('none'),
  /**
   * #1093: NODE_ENV=production with AUTH_MODE=none refuses to start — a
   * deployment that lost its AUTH_MODE line would otherwise serve everything to
   * anyone as a platform admin. Set this to run such a process on purpose.
   */
  AUTH_ALLOW_NONE_IN_PRODUCTION: boolish(false),
  /**
   * #1093: forgot-password and resend-verification return the live token as
   * `debugToken`, so a dev or e2e flow needs no inbox. Off unless asked for;
   * refused under NODE_ENV=production.
   */
  AUTH_ECHO_TOKENS: boolish(false),
  /** Auth flow: login session lifetime. */
  AUTH_SESSION_TTL_HOURS: z.coerce.number().int().positive().default(720),
  /** Auth flow: password-reset token lifetime. */
  AUTH_RESET_TTL_MIN: z.coerce.number().int().positive().default(30),
  /**
   * #102 phase 2: lifetime of a single-use `kt_` URL ticket (POST /v1/auth/url-ticket),
   * the only credential `?token=` accepts (the SSE stream) and what joins /v1/collab.
   */
  AUTH_URL_TICKET_TTL_SEC: z.coerce.number().int().min(5).max(3600).default(60),
  /** Auth flow: allow self-service POST /v1/auth/signup. */
  AUTH_SIGNUP_ENABLED: boolish(true),
  /** Workspace new signups auto-join (empty disables). Defaults to the demo workspace. */
  AUTH_DEFAULT_WORKSPACE_ID: z.string().default('11111111-1111-4111-8111-111111111111'),
  AUTH_DEFAULT_ROLE: z.enum(['viewer', 'editor', 'admin']).default('viewer'),
  /** Public base URL of the web app — every link a mail carries is built on it (docs/features/41). */
  WEB_BASE_URL: z.string().default('http://localhost:5173'),
  /** Lifetime of a `kv_` email-verification link. */
  AUTH_VERIFY_TTL_HOURS: z.coerce.number().int().positive().default(48),
  /** Lifetime of an invite (a `kr_` token with purpose 'invite') — longer than a reset, nobody asked for it. */
  AUTH_INVITE_TTL_HOURS: z.coerce.number().int().positive().default(72),
  /**
   * Refuse session principals whose address is unproven (403 `emailUnverified`)
   * everywhere but the routes that let them prove it. Off by default outside
   * production: an unverified person can work and is nagged by a banner. Under
   * NODE_ENV=production an unset value means on (#1143, `validateEnv`), so a
   * deployment that lost the line fails closed; `false` still turns it off.
   * API keys are minted by an admin and are never refused for this.
   */
  AUTH_REQUIRE_VERIFIED_EMAIL: boolish(false),

  /**
   * Enterprise SSO (#75). Off: every /v1/auth/sso|oidc route and the identity
   * provider settings answer 404, and sign-in is exactly the password + key flow.
   * Needs AUTH_MODE=api-key, and SETTINGS_ENCRYPTION_KEY to store a client secret.
   */
  AUTH_SSO_ENABLED: boolish(false),
  /** Issuer / discovery / token endpoints on private ranges — an on-prem Keycloak. Mirrors AI_PLUGINS_ALLOW_PRIVATE_URLS. */
  AUTH_SSO_ALLOW_PRIVATE_URLS: boolish(false),
  /** Lifetime of one SSO login transaction (start → IdP → callback). */
  AUTH_SSO_STATE_TTL_SEC: z.coerce.number().int().min(60).max(3600).default(600),
  /**
   * Instance ceiling on password sign-in. False: login, signup and forgot-password
   * refuse every address but AUTH_BREAK_GLASS_EMAILS, and the login page offers SSO only.
   */
  AUTH_PASSWORD_LOGIN_ENABLED: boolish(true),
  /** Comma-separated addresses that may always use a password — the way back in when an IdP is down. */
  AUTH_BREAK_GLASS_EMAILS: z.string().default(''),
  /**
   * LDAP / Active Directory bind sign-in (#75) as an identity provider kind.
   * Rides on AUTH_SSO_ENABLED: off, the kind cannot be created and an existing
   * LDAP provider neither appears on /login nor signs anyone in.
   */
  AUTH_LDAP_ENABLED: boolish(false),
  /** Plain ldap:// without StartTLS — the password crosses the wire in clear. A lab directory only. */
  AUTH_LDAP_ALLOW_INSECURE: boolish(false),
  /**
   * SCIM 2.0 provisioning (#75) at /v1/scim/v2, authenticated by per-workspace
   * `kscim_` tokens. Off: those routes and the token settings answer 404.
   * Independent of AUTH_SSO_ENABLED; needs AUTH_MODE=api-key.
   */
  AUTH_SCIM_ENABLED: boolish(false),
  /** Cap on a SCIM list page (`count`). */
  AUTH_SCIM_MAX_PAGE: z.coerce.number().int().min(1).max(1000).default(200),

  /**
   * Mailer (docs/features/41). `log` writes each message to the worker log and
   * sends nothing — the default, so dev and CI never open a socket. `smtp`
   * sends through MAIL_SMTP_URL (`smtp://` STARTTLS or `smtps://` implicit TLS),
   * which any provider accepts. Credentials go either in the URL's userinfo,
   * URL-encoded, or in MAIL_SMTP_USER / MAIL_SMTP_PASS verbatim — never both.
   */
  MAIL_TRANSPORT: z.enum(['log', 'smtp']).default('log'),
  MAIL_SMTP_URL: z.string().default(''),
  /** SMTP auth beside a credential-free MAIL_SMTP_URL, so the URL can be a plain variable. */
  MAIL_SMTP_USER: z.string().default(''),
  MAIL_SMTP_PASS: z.string().default(''),
  /** RFC 5322 From — the domain is the one SPF/DKIM must be set up for. */
  MAIL_FROM: z.string().default('Knowledge <no-reply@localhost>'),
  /** Operator switch for notification mail; auth mail is unaffected. */
  MAIL_NOTIFICATIONS_ENABLED: boolish(true),

  /** Phase 5 optional BM25 layer (plan.md §11) — 'none' keeps search vector-only. */
  FULLTEXT_PROVIDER: z.enum(['none', 'opensearch']).default('none'),
  OPENSEARCH_URL: z.string().optional().default('http://localhost:9200'),
  OPENSEARCH_INDEX: z.string().optional().default('knowledge-chunks'),
  /**
   * How long a search waits for the BM25 leg (#173). Past it, or on any error,
   * the search answers from vectors alone and says `degraded: ['fulltext']`.
   */
  FULLTEXT_TIMEOUT_MS: z.coerce.number().int().positive().default(1500),

  /** Phase 5 stale-doc detection & reindex scheduling (worker sweeper). */
  STALE_SWEEP_ENABLED: boolish(true),
  /**
   * Permission-aware retrieval (#76). A caller's hidden (member) or reachable
   * (guest) page list goes to ArcadeDB and OpenSearch as a predicate up to this
   * length; past it the stores filter what they scanned in memory instead.
   */
  ACL_DENY_LIST_MAX: z.coerce.number().int().min(0).default(5000),
  /** Candidate multiplier when a caller's restrictions could not be pushed into the stores. */
  SEARCH_ACL_OVERFETCH: z.coerce.number().int().min(1).default(5),
  /** Cap on candidates per leg for the one refill round after the permission post-filter. */
  SEARCH_ACL_MAX_FETCH: z.coerce.number().int().positive().default(500),
  /** Worker tick that copies changed page restrictions onto chunk stamps in ArcadeDB/OpenSearch. */
  ACL_RESTAMP_TICK_MS: z.coerce.number().int().min(1000).default(30_000),
  /** Pages re-stamped per tick. */
  ACL_RESTAMP_BATCH: z.coerce.number().int().positive().default(200),
  /**
   * How long a live connection (SSE/WS) trusts the visibility it computed for
   * its holder (#76) before asking PG again. An `acl.changed` event clears it
   * at once; this bounds what a missed one costs.
   */
  ACL_CACHE_TTL_MS: z.coerce.number().int().min(0).default(5000),
  /**
   * How long this process trusts a cached membership row and `AccessScope`
   * (#1652, docs/features/90 phase 2) before reading PostgreSQL again. Dropped
   * at once by `acl.changed` / `permissions.changed` — locally at the write and
   * in every other process from the bus — so this only bounds what a missed
   * frame costs. `0` disables the cache. Not `ACL_CACHE_TTL_MS`: that one is
   * the live stream's per-connection visibility cache.
   */
  ACCESS_CACHE_TTL_MS: z.coerce.number().int().min(0).default(5000),

  /** Days a pending access request waits on a manager before it expires (#76). */
  ACCESS_REQUEST_TTL_DAYS: z.coerce.number().int().positive().default(30),
  /**
   * Page verification and knowledge health (docs/features/39 + 40, issue #66).
   * Defaults, not ceilings: a `knowledge_health_settings` row overrides each
   * per workspace, and an absent row reproduces exactly these values.
   */
  /** Days a stamp holds before it reads `expired`; 0 = never. */
  VERIFICATION_DEFAULT_REVIEW_DAYS: z.coerce.number().int().min(0).default(90),
  /** How long before expiry the owner is reminded. */
  VERIFICATION_REMIND_BEFORE_DAYS: z.coerce.number().int().min(0).default(7),
  /** No write, comment or verification for this long and a page reads `inactive`; 0 disables. */
  PAGE_INACTIVE_AFTER_DAYS: z.coerce.number().int().min(0).default(180),
  /** A head revision whose body (without frontmatter) is at most this long is an empty page. */
  EMPTY_PAGE_MAX_CHARS: z.coerce.number().int().min(0).default(40),
  /** The API-side sweeper that reminds, expires and fills `body_chars` for legacy revisions. */
  VERIFICATION_SWEEP_ENABLED: boolish(true),
  /** Kill switch for the trust re-rank in search; false restores the pre-#66 order exactly. */
  SEARCH_TRUST_RANKING: boolish(true),
  /**
   * Absolute cosine floor for the vector leg (#401), the default of a
   * workspace's `minCosine`. It depends on the embedding model, so the code
   * default is 0 (none): 0.4 suits bge-m3, where off-topic queries top out
   * near 0.37 and real questions start near 0.49, and would empty every search
   * on the stub embedder.
   */
  SEARCH_MIN_COSINE: z.coerce.number().min(0).max(1).default(0),
  /**
   * AI-readable output (issue #68): `GET /v1/documents/:id/markdown` and
   * `Accept: text/markdown` on `/content`. Kill switch — false 404s the routes
   * and `/content` stays JSON-only.
   */
  AI_READABLE_ENABLED: boolish(true),
  /**
   * Share links (docs/features/43, issue #77). PUBLIC_SHARING_ENABLED is the
   * ceiling over every workspace's `publishing_settings` switch: false refuses
   * new links and 404s every existing one, whatever the workspace says.
   */
  PUBLIC_SHARING_ENABLED: boolish(true),
  /** Longest a share link may live, in days; a longer or never-expiring request is cut to it. 0 = no cap. */
  SHARE_LINK_MAX_TTL_DAYS: z.coerce.number().int().min(0).default(0),
  /** How long a password-unlocked share stays open in one browser. */
  SHARE_UNLOCK_TTL_MIN: z.coerce.number().int().positive().default(720),
  /** Per-IP requests a minute across the anonymous /v1/public routes. */
  PUBLIC_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(120),
  /** Password attempts per IP and link in 15 minutes before the unlock answers 429. */
  PUBLIC_UNLOCK_ATTEMPTS_PER_15MIN: z.coerce.number().int().positive().default(10),
  /** Exports a share link's readers may ask for in an hour (#161): per IP and link, and per link. Fail-closed. */
  PUBLIC_EXPORTS_PER_HOUR_PER_IP: z.coerce.number().int().positive().default(5),
  PUBLIC_EXPORTS_PER_HOUR_PER_LINK: z.coerce.number().int().positive().default(30),
  /**
   * Published sites (docs/features/44, issue #77). PUBLIC_SITES_ENABLED is the
   * ceiling over the workspace's `allow_public_sites` switch: false refuses to
   * publish and 404s every live site.
   */
  PUBLIC_SITES_ENABLED: boolish(true),
  /**
   * Sites are served at `<slug>.<PUBLISH_BASE_DOMAIN>`. Empty = path mode,
   * `${WEB_BASE_URL}/pub/<slug>`. The web SSR reads the same variable.
   */
  PUBLISH_BASE_DOMAIN: z
    .string()
    .default('')
    .transform((v) => v.trim().toLowerCase().replace(/^\.+|\.+$/g, '')),
  /** How long a live version waits after a change before it rebuilds; later changes in the window ride along. */
  SITE_BUILD_DEBOUNCE_MS: z.coerce.number().int().min(0).default(30_000),
  /** Most pages one site version publishes; the rest is cut and the build says so. */
  SITE_MAX_PAGES: z.coerce.number().int().positive().default(2000),
  /**
   * Whether sites may answer on their own hostnames (issue #77 phase 2b). The
   * front proxy must route those hosts here and terminate TLS for them (Caddy
   * on-demand TLS, see Caddyfile.sites.example). false: admins are told so,
   * adding a domain is refused, and no custom hostname resolves.
   */
  SITE_CUSTOM_DOMAINS: boolish(true),
  /**
   * How long a site sign-in lasts (issue #77 phase 3): a workspace member's
   * through the app, or a visitor's through a customer-signed JWT, which is
   * also held to the token's own `exp`.
   */
  SITE_VISITOR_TTL_MIN: z.coerce.number().int().positive().default(1440),
  /**
   * Ask on published sites (issue #77 phase 3): the most answers one site may
   * give a day. A ceiling over each site's own budget, not only its default;
   * 0 turns Ask off everywhere.
   */
  PUBLIC_ASK_DAILY_BUDGET: z.coerce.number().int().min(0).default(200),
  /** Questions per minute from one address, across every site. */
  PUBLIC_ASK_RATE_PER_MIN: z.coerce.number().int().positive().default(6),
  /** Tick of PublishingSweeper: pending domain checks and lost site builds. */
  PUBLISHING_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  /**
   * Export (issue #77 phase 2c, docs/features/45). PDF goes through a Gotenberg
   * sidecar's Chromium (`make infra-up-gotenberg`); empty = no PDF, and the
   * dialog says why. ZIP and HTML need nothing beyond the worker.
   */
  GOTENBERG_URL: z.string().default(''),
  /**
   * Where the worker reaches the web server, which renders an export's HTML
   * with the reader's own parser (`POST /_internal/export/render`). In compose
   * that is the web service by name, not WEB_BASE_URL.
   */
  WEB_INTERNAL_URL: z.string().default('http://localhost:5173'),
  /** Most pages one export may hold; a larger request is refused before it is queued. */
  EXPORT_MAX_PAGES: z.coerce.number().int().positive().default(500),
  /** Most bytes one export may hold — sources, attachments and the file written (256 MB). */
  EXPORT_MAX_BYTES: z.coerce.number().int().positive().default(268_435_456),
  /** How long a finished export can be downloaded before its file is deleted. */
  EXPORT_TTL_HOURS: z.coerce.number().int().positive().default(72),
  /** Exports one worker builds at once. */
  EXPORT_CONCURRENCY: z.coerce.number().int().positive().default(2),
  /** Wall-clock ceiling for rendering and converting one export; past twice this the sweeper fails it. */
  EXPORT_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
  // ---- Embeds (#470, docs/features/64) ----
  /** Items per embed group; more stay links, with a warning on the revision. */
  EMBED_MAX_ITEMS: z.coerce.number().int().positive().default(DEFAULT_EMBED_MAX_ITEMS),
  /** Figma render scale for a snapshot, before the pixel cap below. */
  EMBED_SNAPSHOT_SCALE: z.coerce.number().positive().max(4).default(2),
  /** Longest side of a snapshot, in pixels. */
  EMBED_SNAPSHOT_MAX_PX: z.coerce.number().int().positive().default(4096),
  /** Text layers kept per item, in bytes. */
  EMBED_TEXT_MAX_BYTES: z.coerce.number().int().positive().default(2048),
  /** Hours between a Figma connector's checks of pinned frames for design changes. */
  EMBED_CHECK_INTERVAL_HOURS: z.coerce.number().positive().default(6),
  /** Cap on pages in one llms-full.txt; past it the dump ends with a truncation marker. */
  LLMS_FULL_MAX_DOCS: z.coerce.number().int().positive().default(2000),
  /** Cap on bytes streamed in one llms-full.txt (20 MB). */
  LLMS_FULL_MAX_BYTES: z.coerce.number().int().positive().default(20_000_000),
  /** Parallel S3 reads while streaming llms-full.txt. */
  AI_READABLE_FETCH_CONCURRENCY: z.coerce.number().int().positive().default(8),
  // Background agent schedules (docs/features/20). Off by default: the failure
  // mode of unattended AI is an avalanche, not a slow queue.
  AGENT_SCHEDULE_ENABLED: boolish(false),
  // Event-triggered agent runs (#70). The kill switch for the listener, off by
  // default for the same reason; a trigger is also off until an admin enables it.
  AGENT_TRIGGERS_ENABLED: boolish(false),
  /** Triggered runs one workspace may have pending or running at once. */
  AGENT_TRIGGER_MAX_ACTIVE: z.coerce.number().int().min(0).default(5),
  /** The cooldown a new trigger starts with, per subject. The trigger's own column decides after that. */
  AGENT_TRIGGER_COOLDOWN_MINUTES: z.coerce.number().int().min(0).max(10_080).default(60),
  /**
   * Largest body a signed agent-trigger webhook accepts, in bytes (#70). Below
   * HTTP_BODY_LIMIT on purpose: a run keeps only AGENT_WEBHOOK_PAYLOAD_MAX_CHARS
   * of it, and an unauthenticated caller should not get to make the API hash
   * two megabytes. Checked before the signature.
   */
  AGENT_WEBHOOK_MAX_BYTES: z.coerce.number().int().positive().default(65_536),
  /** How far `X-Knowledge-Timestamp` may be from the server's clock — the replay window. */
  AGENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  /**
   * Active learnings one prompt takes, newest first (#70). Bounded so a team's
   * corrections cannot quietly eat the context window documents need.
   */
  AGENT_LEARNINGS_MAX: z.coerce.number().int().min(0).max(100).default(20),
  /**
   * The learner (#305): a fifth process, `learner.main.ts`, that clusters the
   * findings people kept dismissing and has the `coach` draft each recurring
   * one as a PROPOSED learning an admin reviews, and flags active learnings
   * that did not lower dismissals. Off by default: with it off the process
   * idles, and nothing it writes exists. It never activates or archives.
   *
   * It wakes every LEARNER_TICK_MS and passes over each workspace at most once
   * a day, never starting a pass while one is in flight. A cluster is dismissed
   * findings of one agent in one project within LEARNER_WINDOW_DAYS whose
   * embeddings sit at or above LEARNER_CLUSTER_THRESHOLD raw cosine to its
   * running centroid; it qualifies at LEARNER_MIN_DISMISSALS findings from
   * LEARNER_MIN_PEOPLE distinct dismissers. The threshold was measured with
   * `make backtest ARGS="--learner"` on bge-m3 (docs/features/55-learning-loop.md
   * §Calibration); re-run it when the embedding model changes. The same
   * threshold folds a drafted learning into a near-identical existing one.
   * LEARNER_MIN_RUNS runs on each side of an activation are needed before the
   * before/after check says anything.
   */
  LEARNER_ENABLED: boolish(false),
  LEARNER_TICK_MS: z.coerce.number().int().min(10_000).default(900_000),
  LEARNER_WINDOW_DAYS: z.coerce.number().int().positive().default(30),
  LEARNER_CLUSTER_THRESHOLD: z.coerce.number().min(0).max(1).default(0.7),
  LEARNER_MIN_DISMISSALS: z.coerce.number().int().min(2).default(3),
  LEARNER_MIN_PEOPLE: z.coerce.number().int().min(1).default(2),
  LEARNER_MIN_RUNS: z.coerce.number().int().min(1).default(20),
  /**
   * Re-read a repository connector's AGENTS.md / CLAUDE.md / .cursorrules…
   * after each successful sync (#70). On by default: an import only ever
   * creates DISABLED skills, and an enabled one's text changes only when an
   * admin accepts the upstream diff. Off leaves the connector page's Import.
   */
  REPO_GUIDANCE_IMPORT_ENABLED: boolish(true),
  STALE_INDEXING_TIMEOUT_MIN: z.coerce.number().int().positive().default(15),
  STALE_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),

  /**
   * Feature 09 AI assistant (docs/features/09) — 'none' disables the LLM endpoints.
   * All non-none providers use the official `openai` SDK. `deepseek` and
   * `gen-api` are named shorthands that only pre-fill BASE_URL/MODEL from
   * PROVIDER_DEFAULTS — https://api.deepseek.com and
   * https://proxy.gen-api.ru/v1 respectively. gen-api.ru is an aggregator, so
   * one credential reaches GPT, Claude and Gemini models by id.
   */
  ASSISTANT_PROVIDER: z.enum(['none', 'openai-compatible', 'deepseek', 'gen-api']).default('none'),
  ASSISTANT_BASE_URL: z.string().optional().default(''),
  ASSISTANT_MODEL: z.string().optional().default(''),
  ASSISTANT_API_KEY: z.string().optional().default(''),
  /**
   * Tool harness: max tool executions per /v1/assistant/ask request (0 = plain chat).
   *
   * Was 6, which a single real question spent on search -> read x2 -> explore ->
   * list_relations before the harness forced a toolless final round — the model
   * answered from half the evidence it had asked for. MAX_ROUNDS in
   * assistant.client.ts scales off this, so raising it here actually buys rounds.
   */
  ASSISTANT_MAX_TOOL_CALLS: z.coerce.number().int().min(0).max(64).default(24),
  /** Upstream request timeout for the assistant provider. */
  ASSISTANT_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  /**
   * A cited page whose head changed longer ago than this counts as stale
   * evidence in the answer's confidence (docs/features/38). Confidence only —
   * nothing is hidden or re-ranked by it.
   */
  ANSWER_STALE_SOURCE_DAYS: z.coerce.number().int().positive().default(180),
  /**
   * Votes and implicit low-confidence signals on answers (docs/features/38,
   * phase 2). Off: the vote routes and knowledge_feedback refuse, and the
   * harness records no signals. A master switch for an operator who does not
   * want question text in PostgreSQL at all.
   */
  ANSWER_FEEDBACK_ENABLED: boolish(true),
  /**
   * Feedback rows and closed knowledge issues older than this are purged by
   * the report sweeper's retention tick (docs/features/38, phase 3). Stored
   * question text is user content and must not live forever.
   */
  ANSWER_FEEDBACK_RETENTION_DAYS: z.coerce.number().int().positive().default(180),
  /**
   * Usage & search analytics (#79): page views, searches and MCP tool calls as
   * rows in PostgreSQL. A ceiling — a workspace may turn it off, never on past
   * this. Off, nothing is recorded and every request behaves as before.
   */
  ANALYTICS_ENABLED: boolish(true),
  /**
   * HMAC key for `reader_key`, which counts readers without naming them.
   * Empty: derived from SETTINGS_ENCRYPTION_KEY; both empty, a per-process
   * random key, so unique readers restart with the process (warned at boot).
   */
  ANALYTICS_READER_SECRET: z.string().default(''),
  /** Per-view cap on a web view's active read time, in ms: a tab left open all day reads as half an hour. */
  ANALYTICS_READ_TIME_CAP_MS: z.coerce.number().int().positive().default(1_800_000),
  /**
   * A page older than this many days that nobody opened in the app within it
   * is `unread`; one no search returned either is `dead` (knowledge health,
   * project analytics).
   */
  ANALYTICS_DEAD_PAGE_DAYS: z.coerce.number().int().positive().default(90),
  /** Days analytics rows are kept. A ceiling: a workspace may keep them for less, never more. */
  ANALYTICS_RETENTION_DAYS: z.coerce.number().int().positive().default(180),
  /** After this many days a recorded search loses its text and keeps its hash, so grouping still works. */
  ANALYTICS_QUERY_TEXT_DAYS: z.coerce.number().int().positive().default(90),
  /** Knowledge issues one principal (per API key when present) may file per 24 h; past it a report is 429. */
  KNOWLEDGE_ISSUE_DAILY_LIMIT: z.coerce.number().int().positive().default(50),
  /**
   * Sentinel report checks one workspace may have waiting. Past this a report
   * stays `open` for a person instead of queueing a model run — the
   * DriftTriggerService MAX_PENDING rule, made an env var.
   */
  KNOWLEDGE_ISSUE_MAX_PENDING_CHECKS: z.coerce.number().int().positive().default(10),
  /**
   * The surveyor (docs/features/38, phase 4): how far back a run reads answer
   * feedback, the smallest cluster it reports, the cosine threshold two
   * questions must clear to be one topic, and the most signals one run reads.
   */
  COVERAGE_WINDOW_DAYS: z.coerce.number().int().positive().default(30),
  COVERAGE_MIN_CLUSTER_SIZE: z.coerce.number().int().min(1).default(3),
  COVERAGE_SIMILARITY: z.coerce.number().min(0).max(1).default(0.82),
  COVERAGE_MAX_QUESTIONS: z.coerce.number().int().positive().default(2_000),
  /**
   * Styleguides (#74): the most rules one styleguide may hold — every rule is
   * in every lint prompt, so this bounds the prompt — and the most violations
   * one lint reports, so a long page cannot bury its reader.
   */
  STYLEGUIDE_MAX_RULES: z.coerce.number().int().positive().default(50),
  LINT_MAX_FINDINGS: z.coerce.number().int().positive().default(15),
  /**
   * The style lint of merge requests (#74, phase 2): the ceiling of every
   * workspace's and project's lint policy, and the policy of one that sets
   * none. `off` (the default) lints nothing anywhere. A scope may ask for a
   * narrower policy, never a wider one (off < warn < block). `block` lets the
   * merge gate hold a merge request while the check of its head is to come or
   * found an unresolved error-severity violation (phase 3).
   */
  STYLE_LINT_POLICY: z.enum(['off', 'warn', 'block']).default('off'),
  /** Lint checks one workspace may have waiting; past it a head waits for the next tick. */
  LINT_MAX_PENDING_PER_WORKSPACE: z.coerce.number().int().positive().default(20),
  /**
   * The quality auditor (#74, phase 4): the most pages one run scores (one
   * model call each, unless the page's revision was scored already), how many
   * days a score stands before an unchanged page is re-scored (a workspace may
   * override it in ai_settings), the mean-embedding cosine two pages must clear
   * to be reported as near-duplicates, and the overall score below which a page
   * becomes a finding.
   */
  QUALITY_AUDIT_MAX_PAGES: z.coerce.number().int().positive().default(200),
  QUALITY_AUDIT_DAYS: z.coerce.number().int().positive().default(7),
  QUALITY_DUPLICATE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.92),
  QUALITY_FINDING_THRESHOLD: z.coerce.number().int().min(0).max(100).default(50),

  /**
   * The arbiter (#81, phase 5): the chunk cosine two passages from different
   * pages must clear to be judged at all (pages that share an entity get 0.1
   * of slack), the confidence below which the judge's "contradicts" is
   * dropped, and the most pairs one run judges — one model call each.
   */
  CONTRADICTION_MIN_SIMILARITY: z.coerce.number().min(0).max(1).default(0.82),
  CONTRADICTION_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.7),
  CONTRADICTION_MAX_PAIRS_PER_RUN: z.coerce.number().int().positive().default(20),

  /**
   * The decision model's ceiling (#530, docs/features/67). `none` turns every
   * decision route off for the deployment, whatever a workspace saved;
   * `gen-api` lets a workspace route a gen-api profile to the `decision`
   * purpose, which then asks TypeSafe Jev through gen-api's `jev` network.
   */
  DECISION_PROVIDER: z.enum(['none', 'gen-api']).default('none'),

  /**
   * Community summaries (#81, phase 7). Off by default: each rebuild costs one
   * model call per community. On, the atlas agent groups pages into
   * communities and summarises at most COMMUNITY_MAX_PER_RUN of them; an
   * unchanged graph skips the rebuild.
   */
  COMMUNITY_SUMMARIES_ENABLED: boolish(false),
  COMMUNITY_MAX_PER_RUN: z.coerce.number().int().positive().default(30),

  /**
   * Feature 12 AI settings: AES-256-GCM key (base64, 32 bytes) for provider
   * credentials stored in ai_settings/ai_plugins. Empty disables secret WRITES
   * (everything else keeps working) rather than failing boot — same fail-soft
   * spirit as ASSISTANT_PROVIDER=none. Generate: openssl rand -base64 32
   */
  SETTINGS_ENCRYPTION_KEY: z.string().optional().default(''),
  /** Feature 12 plugins: allow MCP server URLs on private/loopback ranges (self-hosted). */
  AI_PLUGINS_ALLOW_PRIVATE_URLS: boolish(false),
  /**
   * Allow a workspace's model provider base URL (ai_settings and ai_providers)
   * on private/loopback ranges and over http: a self-hosted Ollama or LiteLLM.
   * The ASSISTANT_BASE_URL endpoint is the operator's and is always allowed
   * (GHSA-7hf4-5chc-29gr). Mirrors AI_PLUGINS_ALLOW_PRIVATE_URLS.
   */
  AI_PROVIDERS_ALLOW_PRIVATE_URLS: boolish(false),

  /**
   * Web research (docs/features/25): the CEILING on how much of the open web
   * the assistant may reach, not a default.
   *
   * `ai_settings.web_access_mode` is clamped to this rather than inheriting it,
   * because a workspace admin must not be able to switch on the open web in a
   * deployment where that was decided against. Feature 20 already committed to
   * the rule: settings intersect, never union.
   *
   * `off` keeps every existing deployment byte-identical — the two web tools
   * are not offered to the model at all.
   */
  WEB_ACCESS_MODE: z.enum(['off', 'allowlist', 'open']).default('off'),

  /**
   * SearXNG JSON endpoint, e.g. `http://searxng:8080`. Unset means fetching a
   * named URL still works and searching does not.
   *
   * Deliberately a URL rather than a `WEB_SEARCH_PROVIDER` enum: there is one
   * backend, and an enum's `none` would mean "the tools do not exist", which
   * WEB_ACCESS_MODE=off already says in the setting that also says it to the
   * workspace. The interface arrives with the second backend, shaped by what
   * the two actually differ on.
   *
   * NOTE: SearXNG's JSON API is off by default — `formats: [json]` has to be
   * set in its settings.yml or every query comes back as HTML.
   */
  WEB_SEARCH_URL: z.string().optional().default(''),

  /**
   * Ceiling for `ai_settings.external_ai_actions` (issue #68): whether a page's
   * AI actions menu may offer "Open in ChatGPT / Claude / Cursor", which put the
   * page's content into a vendor URL. false removes them for every workspace,
   * whatever the workspace setting says; the admin page shows the clamp.
   */
  AI_EXTERNAL_ACTIONS_ENABLED: boolish(true),

  /**
   * Largest page (in characters) "Open in ChatGPT / Claude / Cursor" puts
   * inline into the vendor URL. A longer page is copied to the clipboard
   * instead, with a toast telling the reader to paste it (issue #68).
   */
  AI_ACTION_INLINE_MAX_CHARS: z.coerce.number().int().positive().default(6000),

  /**
   * Agent-session memory (issue #73): coding agents propose what they learned
   * as merge requests. CAPTURE_ENABLED and the two limits are CEILINGS for the
   * workspace's AI settings — a workspace may ask for less, never more — and
   * the settings page shows both values. The limits are counted over the
   * capture rows themselves, per key per rolling hour and per workspace per
   * rolling day.
   */
  CAPTURE_ENABLED: boolish(true),
  CAPTURE_PER_KEY_PER_HOUR: z.coerce.number().int().min(0).default(30),
  CAPTURE_PER_WORKSPACE_PER_DAY: z.coerce.number().int().min(0).default(500),
  /**
   * Cosine similarity against the nearest page above which a capture is a
   * duplicate candidate, and above which it amends that page instead of
   * starting a new one. Defaults, not ceilings: a workspace tunes them to its
   * embedding model. Raw cosine from the vector leg — not a fused search score.
   * Measured on bge-m3 with `make backtest ARGS="--captures"` (#234); the run
   * and why these values held are in docs/features/50-agent-memory.md
   * §Calibration. Re-run it when the embedding model changes.
   */
  CAPTURE_DEDUPE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.92),
  CAPTURE_AMEND_THRESHOLD: z.coerce.number().min(0).max(1).default(0.8),
  /** Longest capture payload, in characters, summed over its text fields. */
  CAPTURE_MAX_CHARS: z.coerce.number().int().positive().default(8000),
  /** The capture sweeper's tick, and how old a claim must be before it re-drives the row. */
  CAPTURE_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  CAPTURE_STALE_MS: z.coerce.number().int().positive().default(300_000),

  /**
   * API reference documents (#78). A spec larger than this, or defining more
   * operations, is refused at finalize (422) and at ingestion — the operation
   * count is the graph and projection fan-out of one revision.
   */
  API_SPEC_MAX_BYTES: z.coerce.number().int().positive().default(5_000_000),
  API_SPEC_MAX_OPERATIONS: z.coerce.number().int().positive().default(2000),

  /**
   * The try-it proxy (#78): POST /v1/api-specs/:id/try sends a request to a
   * server the spec names, for an API that does not allow CORS. The mode is a
   * CEILING the workspace setting can only narrow, as WEB_ACCESS_MODE is for
   * web research: `allowlist` reaches only hosts the workspace's source
   * policies allow, `open` any host they do not block. `off` keeps the route
   * refusing and the console browser-direct only.
   */
  API_TRY_PROXY_MODE: z.enum(['off', 'allowlist', 'open']).default('off'),
  /** Let the proxy reach private and loopback addresses (an intranet API). Operator-only. */
  API_TRY_ALLOW_PRIVATE_URLS: boolish(false),
  API_TRY_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  /** A longer response body is cut here and returned with `truncated: true`. */
  API_TRY_MAX_RESPONSE_BYTES: z.coerce.number().int().positive().default(1_000_000),
  /** Proxied requests per user per minute, counted in Redis. */
  API_TRY_RATE_PER_MINUTE: z.coerce.number().int().positive().default(30),
  /**
   * The QA server runner (#483, phase 5): the worker runs a whole suite against
   * a test environment's server. A CEILING: `on` lets a workspace turn it on in
   * its API settings, and runs nothing until one does. It sends exactly as the
   * try-it proxy does — the workspace's proxy mode, source policies and
   * API_TRY_ALLOW_PRIVATE_URLS — so `off` there refuses every step too.
   */
  API_TEST_RUNNER_MODE: z.enum(['off', 'on']).default('off'),

  /**
   * Let the image proxy (#1133) fetch from private/loopback ranges: intranet
   * images hotlinked in pages on a self-hosted deployment. Off, such an image
   * no longer loads in the member app, whose CSP sends it through the proxy.
   */
  IMAGE_PROXY_ALLOW_PRIVATE_URLS: boolish(false),

  /** Allow web targets on private/loopback ranges (self-hosted SearXNG, intranet). */
  WEB_ALLOW_PRIVATE_URLS: boolish(false),

  /** Hard cap on a fetched page before extraction, so one huge URL cannot exhaust the process. */
  WEB_FETCH_MAX_BYTES: z.coerce.number().int().positive().default(2_000_000),

  /** Upstream timeout for one search or one page fetch. */
  WEB_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),

  /** Feature 04: max dependent documents re-indexed per indexed revision (0 disables). */
  DEPENDENT_REINDEX_MAX: z.coerce.number().int().min(0).default(20),

  /**
   * Dynamic workflows (docs/features/17): how many auto-started runs one
   * workspace may have in flight. The cap exists because the failure mode of an
   * event trigger is an LLM avalanche, not a slow queue.
   */
  WORKFLOW_AUTOSTART_MAX_ACTIVE: z.coerce.number().int().min(0).default(5),

  /**
   * How long after a repo-event-triggered run this definition refuses to start
   * another for the same page (docs/features/32).
   *
   * Page events get an absolute "only ever once" guard, because a run's output
   * edits pages and an edit is itself a page event — the chain would feed
   * itself forever. A repo event cannot do that on its own: it is caused by a
   * person on the far side, not by anything this product writes.
   *
   * It is not *quite* impossible, which is why this is a cooldown rather than
   * nothing. A flow that comments on or closes an issue when it finishes makes
   * the far side move, and that comes back as another `repo.*` event. The
   * in-flight guard catches the common shape of that; this bounds the rest.
   */
  WORKFLOW_REPO_RETRIGGER_COOLDOWN_MINUTES: z.coerce.number().int().min(0).default(60),

  /**
   * How long a workflow node may sit claimed (`running`) before the sweeper
   * assumes the worker that took it died and returns it to the queue.
   * Generous by default: a drafting step with tools legitimately takes minutes,
   * and re-queueing a live step means paying for the model call twice.
   */
  WORKFLOW_NODE_STALE_MS: z.coerce.number().int().min(1000).default(15 * 60_000),

  /** Merge gating: approvals required to merge (the author's own approval never counts; 0 disables the gate). */
  MR_REQUIRED_APPROVALS: z.coerce.number().int().min(0).default(1),

  /** Phase 5 trusted-operator graph queries: hard row cap per call. */
  GRAPH_QUERY_MAX_ROWS: z.coerce.number().int().positive().max(1000).default(200),

  /** Rich-editor page attachments: hard per-file ceiling (bytes), enforced at presign and again on confirm. */
  ATTACHMENT_MAX_BYTES: z.coerce.number().int().positive().default(26_214_400),

  /**
   * Document import (docs/features/16). The ceiling is larger than an
   * attachment's because the thing being uploaded is a whole book of a PDF, not
   * a screenshot; it is enforced at presign and again from the bucket's own
   * HEAD, so a client that lies about `sizeBytes` still cannot get past it.
   */
  IMPORT_MAX_BYTES: z.coerce.number().int().positive().default(52_428_800),
  /** Wall-clock ceiling for one parse, so a pathological file fails instead of pinning a worker. */
  IMPORT_PARSE_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),

  /**
   * Size ceilings checked before a body is read whole (#1109). A revision's
   * body, from the bucket's own HEAD at finalize and from `git cat-file -s`
   * before a pushed blob is read; what an archive (PPTX, DOCX, a repository)
   * may inflate to in total, counted from each entry's declared size before it
   * is inflated, and what a downloaded repository archive may weigh; and an
   * embed snapshot fetched from Figma's render host, cut off while it streams
   * (a web source keeps its own 5 MB ceiling, counted the same way).
   */
  REVISION_MAX_BYTES: z.coerce.number().int().positive().default(52_428_800),
  ARCHIVE_MAX_INFLATED_BYTES: z.coerce.number().int().positive().default(536_870_912),
  FETCH_MAX_BYTES: z.coerce.number().int().positive().default(10_485_760),

  /**
   * Memos (#551, docs/features/68): speech-to-text over any OpenAI-compatible
   * `/audio/transcriptions` endpoint — hosted Whisper, whisper.cpp, speaches.
   * Env only, the operator's URL, so it is fetched plainly (as EMBEDDING_* is)
   * rather than through safe-url.ts. `none`, or an empty base URL, turns memos
   * off: /memos says which variable to set and reserve refuses. `gen-api`
   * (#584) calls gen-api's `gen-stt` at a fixed URL and needs only the key;
   * TRANSCRIPTION_BASE_URL and TRANSCRIPTION_MODEL are then unread.
   */
  TRANSCRIPTION_PROVIDER: z.enum(['none', 'openai-compatible', 'gen-api']).default('none'),
  TRANSCRIPTION_BASE_URL: z.string().optional().default(''),
  TRANSCRIPTION_MODEL: z.string().min(1).default('whisper-1'),
  TRANSCRIPTION_API_KEY: z.string().optional().default(''),
  /**
   * Speaker labels on what this server transcribes (#878). Only gen-api can:
   * its `speech-to-text` network (ElevenLabs Scribe) replaces `gen-stt`, at
   * several times the price per minute. Unread by `openai-compatible`.
   */
  TRANSCRIPTION_SPEAKERS: boolish(false),
  /**
   * Sort a memo before it is analysed (#879): one extra model call per memo
   * suggests its type, project and tags, and a memo whose type is not set to
   * auto waits for its owner's confirm. Off = a memo goes straight to analysis,
   * as before.
   */
  MEMO_TRIAGE_ENABLED: boolish(false),
  /** Upload ceiling, enforced at reserve and again from the bucket's HEAD. */
  MEMO_MAX_BYTES: z.coerce.number().int().positive().default(209_715_200),
  /** Length ceiling: the browser's claim at reserve, ffprobe's in the worker. */
  MEMO_MAX_MINUTES: z.coerce.number().int().positive().default(120),
  /** Proposals kept from one memo; each is a merge request somebody reviews. */
  MEMO_MAX_PROPOSALS: z.coerce.number().int().min(0).default(3),
  /** Days a memo's audio is kept; the transcript stays. 0 keeps audio until the memo is deleted. */
  MEMO_AUDIO_RETENTION_DAYS: z.coerce.number().int().min(0).default(30),
  /**
   * The least voiced audio a diarized label needs before it may be compared at
   * all (#1561, docs/features/89 § Thresholds). It is **not** the auto-match
   * line — `SPEAKER_AUTO_*` is, and phase 5 measures it — and a label under this
   * floor is never compared, so a wrong name cannot arrive from a few seconds of
   * speech. Three seconds matches the 3–10 s turns the doc's real-call
   * paragraph names; phase 5 re-measures real recordings and may move it, which
   * is why the key is env. `speaker-sampling.ts` reads it before it cuts a
   * label's turns: a label below the floor is never compared.
   */
  SPEAKER_MIN_SECONDS: z.coerce.number().int().positive().default(3),
  /**
   * The cosine a voice match must reach to become `auto` (#1404 / 3.2,
   * docs/features/89 § Thresholds). `1.0` is “auto off”: the phase-5 corpus sets
   * the real value. 3.3's `resolveSpeakers` is the first reader.
   */
  SPEAKER_AUTO_THRESHOLD: z.coerce.number().min(0).max(1).default(1),
  /**
   * The lead the best candidate needs over the next distinct candidate
   * (#1404 / 3.2, docs/features/89 § Thresholds). `1.0` is “auto off”; a single
   * candidate has no margin, so it is never auto.
   */
  SPEAKER_AUTO_MARGIN: z.coerce.number().min(0).max(2).default(1),
  /**
   * Voice profiles for call participants (#1403, docs/features/89 § Consent):
   * the platform ceiling. Off = no enrollment route, no `voice_profiles` row and
   * no vector; a workspace cannot turn on what this left off. Phase 2.2 mounts
   * the route and is its first reader.
   */
  VOICE_PROFILES_ENABLED: boolish(false),
  /**
   * Where the exported embedding graph lives (#1557, docs/features/89 § Chosen
   * model): the directory holding `ecapa.onnx` and its `.data` weights. Empty =
   * `apps/api/models`, resolved from the app's own location rather than the
   * cwd — the image copies the pair there, and a local run may point this at a
   * build's output instead.
   */
  VOICE_MODEL_DIR: z.string().default(''),
  /**
   * Days a note's audio is kept (#1390, docs/features/88 § Deletion row 5). The
   * transcript survives either way, and 0 keeps audio until the note is
   * deleted. Longer than a memo's 30 on purpose: a memo is a meeting someone
   * writes up this month, a note is a recording its owner may want to hear
   * again. Phase 2.4's sweeper reads it; nothing else does yet.
   */
  NOTE_AUDIO_RETENTION_DAYS: z.coerce.number().int().min(0).default(90),

  /**
   * Workspaces one audit pass reads; the rest are recorded on the note as skipped,
   * so a partial audit says it is partial (docs/features/88 § Cross-workspace audit).
   */
  NOTE_AUDIT_MAX_WORKSPACES: z.coerce.number().int().min(0).default(10),
  /** Pages a pass may read across its searches; a cost knob, not a contract. */
  NOTE_AUDIT_MAX_PAGES: z.coerce.number().int().min(1).default(60),
  /** Findings one pass may keep; a cost knob, not a contract. */
  NOTE_AUDIT_MAX_FINDINGS: z.coerce.number().int().min(1).default(20),

  /**
   * What one person may spend through notes (#1504, docs/features/88 § Auth):
   * creates per rolling day, recorded minutes summed over a rolling 30 days, and
   * `note-auditor` runs per rolling day. Per owner, never per workspace — a note
   * is the person's even when filed. Enforced before the work starts, so a
   * refusal writes nothing; an automatic audit pass over the run cap is
   * truncated rather than refused. `0` disables a bucket, as
   * `NOTE_AUDIO_RETENTION_DAYS` does.
   */
  NOTE_QUOTA_NOTES_PER_DAY: z.coerce.number().int().min(0).default(50),
  NOTE_QUOTA_AUDIO_MINUTES_PER_MONTH: z.coerce.number().int().min(0).default(600),
  NOTE_QUOTA_AUDIT_RUNS_PER_DAY: z.coerce.number().int().min(0).default(300),

  /**
   * The notes ceiling (#1390, docs/features/88): a note is a person's own row,
   * outside every workspace, and this is the server-wide switch over it. Off,
   * every `/v1/notes` route 404s, the signed ingest route 404s for every key's
   * owner, and the `notes` toolset is never offered.
   */
  NOTES_ENABLED: boolish(false),

  /**
   * The largest signed delivery `POST /v1/notes/ingest` accepts (#1473): the
   * raw body is measured before any row is read, and over it is a 413. A
   * transcript is small — 1 MiB is a long meeting's worth of segments.
   */
  NOTE_INGEST_MAX_BYTES: z.coerce.number().int().positive().default(1_048_576),
  /**
   * Signed deliveries one key — and one owner + source — may make a minute
   * (#1473); over it is a 429 with `Retry-After`. Two counters, one budget: a
   * single integration cannot spend another key's or another source's.
   */
  NOTE_INGEST_RATE_PER_MIN: z.coerce.number().int().positive().default(60),

  /**
   * Git remote (#636, docs/features/71). Commit emails are
   * `<userId>@users.noreply.<domain>`, never a person's address. Frozen into
   * each commit as it is written, so a change applies to new commits only.
   */
  GIT_NOREPLY_DOMAIN: z.string().min(1).default('knowledge'),
  /**
   * The env ceiling over the workspace toggle `git` (#636, phase 3). Off, the
   * git process (`git.main.ts`) answers 404 to every `/git/*` request.
   */
  GIT_REMOTE_ENABLED: boolish(false),
  /** The git process's HTTP port; Caddy routes `/git/*` to it. */
  GIT_PORT: z.coerce.number().int().positive().default(3002),
  /**
   * Bare repositories, one per project and visible set, rebuilt from Postgres
   * when missing. A volume in production, so a restart is not a cold build.
   */
  GIT_CACHE_DIR: z.string().min(1).default(join(tmpdir(), 'knowledge-git')),

  /**
   * Connectors (docs/features/19). Allow connector base URLs and git remotes on
   * private/loopback ranges — an on-prem Confluence or a self-hosted GitLab is a
   * legitimate target, but the default refuses them because a URL typed into a
   * settings form is also the classic SSRF shape. Mirrors AI_PLUGINS_ALLOW_PRIVATE_URLS.
   */
  CONNECTOR_ALLOW_PRIVATE_URLS: boolish(false),
  /**
   * Source-backed pages (#674): the `web` connector kind, "Link a source" and
   * the page source panel. A ceiling over the workspace `sources` toggle: off,
   * the routes 404, web sources never sync and the UI hides them.
   */
  WEB_SOURCES_ENABLED: boolish(false),
  /**
   * Memory banks (#986): the Hindsight-compatible routes under `/v1/default`.
   * A ceiling over the workspace `memory` toggle: off, every memory route
   * answers 404 and no memory table is written.
   */
  MEMORY_ENABLED: boolish(false),
  /** Items one retain request may carry. */
  MEMORY_RETAIN_MAX_ITEMS: z.coerce.number().int().min(1).max(1000).default(100),
  /** Characters one retained item may hold. */
  MEMORY_RETAIN_MAX_CHARS: z.coerce.number().int().min(1).default(50_000),
  /** Retain requests one API key (or person) may send a minute. */
  MEMORY_RETAIN_RATE_PER_MIN: z.coerce.number().int().min(1).default(120),
  /** Recall requests one API key (or person) may send a minute. */
  MEMORY_RECALL_RATE_PER_MIN: z.coerce.number().int().min(1).default(300),
  /** Optional cross-encoder after recall's RRF fusion. The base URL includes `/v1`; the provider appends `/rerank`. */
  MEMORY_RERANKER_PROVIDER: z.enum(['none', 'openai-compatible']).default('none'),
  MEMORY_RERANKER_BASE_URL: z.union([z.literal(''), z.string().url()]).optional().default(''),
  MEMORY_RERANKER_MODEL: z.string().optional().default(''),
  MEMORY_RERANKER_API_KEY: z.string().optional().default(''),
  MEMORY_RERANKER_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  MEMORY_RERANKER_CANDIDATE_CAP: z.coerce.number().int().min(1).max(100).default(50),
  /** How the endpoint's `relevance_score` reads: `logit` (raw cross-encoder output, sigmoid-normalized) or `normalized` (already 0–1: Cohere, Jina, LiteLLM, Infinity). */
  MEMORY_RERANKER_SCORE: z.enum(['logit', 'normalized']).default('logit'),
  /**
   * Runtime recall (#1187): the cosine a memory needs before an assistant turn or agent run is handed it. Below it a
   * memory is unrelated, so it neither grounds the turn nor marks it personal. 0.4 separates related from unrelated
   * questions with bge-m3 (related ≥ 0.42, unrelated ≤ 0.34 on production banks); 0 hands back every row, as before.
   */
  MEMORY_RUNTIME_MIN_SEMANTIC: z.coerce.number().min(0).max(1).default(0.4),
  /** Reflect requests one API key (or person) may send a minute. Each is a model call. */
  MEMORY_REFLECT_RATE_PER_MIN: z.coerce.number().int().min(1).default(30),
  /** How long an async retain may stay claimed before the sweeper takes it for a dead worker's. */
  MEMORY_OPERATION_TIMEOUT_MS: z.coerce.number().int().min(1000).default(600_000),
  /** Days a finished operation's row is kept before it is purged. */
  MEMORY_OPERATION_RETENTION_DAYS: z.coerce.number().int().min(1).default(7),
  /** Default minimum seconds between automatic refreshes of one mental model; a model may override it. */
  MEMORY_MENTAL_MODEL_MIN_REFRESH_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(31_536_000).default(300),
  /**
   * Consolidation (#993): model calls one bank may make a UTC day to fold its
   * facts into observations. Low on purpose: each is a paid call, and the
   * backlog waits for the next day rather than the budget.
   */
  MEMORY_CONSOLIDATION_DAILY_CALLS: z.coerce.number().int().min(0).default(20),
  /**
   * The graph wire (#1008): entities one `read_graph` or `search_nodes` call
   * returns at most. The MCP reference memory server has no ceiling; here the
   * result says when this one cut it.
   */
  MEMORY_GRAPH_READ_MAX_ENTITIES: z.coerce.number().int().min(1).default(500),
  /**
   * Let a `web` source fetch a private or loopback address. Separate from
   * CONNECTOR_ALLOW_PRIVATE_URLS because any editor can link a source, where
   * only an admin sets up a connector.
   */
  WEB_SOURCE_ALLOW_PRIVATE: boolish(false),
  /**
   * Crawled `web` trees (#674, phase 3), each a ceiling a workspace setting
   * may only lower: pages one crawl reads, and the change that waits for a
   * person — more than CONFIRM_FIRST new pages on a first crawl, or more than
   * CONFIRM_CHANGE added plus dropped on a later one.
   */
  WEB_SOURCE_CRAWL_MAX_PAGES: z.coerce.number().int().positive().default(200),
  WEB_SOURCE_CRAWL_CONFIRM_FIRST: z.coerce.number().int().nonnegative().default(50),
  WEB_SOURCE_CRAWL_CONFIRM_CHANGE: z.coerce.number().int().nonnegative().default(20),
  /** Items one sync run will touch, so a 50k-page space cannot pin a worker forever. */
  CONNECTOR_SYNC_MAX_ITEMS: z.coerce.number().int().positive().default(1_000),
  /** Wall-clock ceiling for one sync run. */
  CONNECTOR_SYNC_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
  /** Worker-side schedule sweeper for connectors with syncIntervalMinutes set. */
  CONNECTOR_SCHEDULE_ENABLED: boolish(true),
  /**
   * Trace the sync (docs/features/26): every upstream request, every level of
   * the tree walk, and the decision taken for each item. Off by default — it is
   * verbose enough to be useless in production, and its whole point is
   * diagnosing "the connector pulled nothing and said nothing".
   */
  CONNECTOR_DEBUG: boolish(false),
  /**
   * Items processed before the run checkpoints and re-enqueues itself. This is
   * what keeps a large space from dying on CONNECTOR_SYNC_TIMEOUT_MS, and it is
   * also how often a pause is noticed.
   */
  CONNECTOR_SYNC_BATCH: z.coerce.number().int().positive().default(25),
  /**
   * Minutes between ACL-only refreshes of a connector that mirrors access
   * (#76), when the connector does not set its own. Permission calls only, no
   * content fetch; a due check inside the schedule sweeper's tick.
   */
  CONNECTOR_ACL_SYNC_DEFAULT_MIN: z.coerce.number().int().positive().default(60),
  /**
   * Pipeline plugins (docs/features/91 § Plugins, #1713): the whole feature
   * gate, deployment-wide — deliberately not a per-workspace `@Feature`. Off,
   * the three `/v1/connector-plugins` routes answer 404 exactly as if they
   * were not mounted, and nothing reads or writes `connector_plugins`. The
   * worker's own gate lands with 6.3; nothing executes a plugin byte yet.
   */
  CONNECTOR_PLUGIN_SCRIPTS: boolish(false),
  /**
   * The sandbox host's per-plugin wall budget (docs/features/91 § Plugins,
   * #1716): the interrupt that stops one plugin's evaluation once it has run
   * this long. The host is pure — it takes this as `runPlugin`'s `timeoutMs`
   * and reads no env itself; no route reads the key yet, 6.3 wires the worker
   * to pass it through.
   */
  CONNECTOR_PLUGIN_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),

  /**
   * Code research (docs/features/31). A repository read by the code tools is
   * downloaded once and held in memory: this is how long a snapshot stays
   * fresh, and how much every snapshot in one process may hold together before
   * the least recently used one is dropped. Per process — the API and the
   * worker each keep their own, deliberately, rather than putting a live
   * repository's contents into a second system.
   */
  CODE_SNAPSHOT_TTL_MS: z.coerce.number().int().positive().default(600_000),
  CODE_SNAPSHOT_MAX_BYTES: z.coerce.number().int().positive().default(268_435_456),

  /**
   * Repo wiki (docs/features/46). Both are ceilings, not defaults: a repository's
   * `.knowledge/wiki.yml` or a connector override may ask for less, never more,
   * and the Wiki tab shows what was asked beside what applied.
   */
  WIKI_MAX_EFFORT: z.enum(['low', 'medium', 'high']).default('medium'),
  WIKI_DIAGRAM_MAX_NODES: z.coerce.number().int().min(4).max(200).default(40),
  /** Code-tool calls one wiki section may make at effort `high`; lowers, never raises, the agent's own budget. */
  WIKI_HIGH_EFFORT_MAX_TOOL_CALLS: z.coerce.number().int().min(1).max(64).default(24),
  /**
   * How long a push-triggered wiki run waits before it starts. Pushes inside
   * the window fold into the same queued run, so a burst of commits is one sync.
   */
  WIKI_PUSH_DEBOUNCE_MS: z.coerce.number().int().min(0).max(3_600_000).default(120_000),
  /** Release notes: tags generated on a connector's first sync — older ones are listed, not generated. */
  CHANGELOG_MAX_RELEASES: z.coerce.number().int().min(1).max(200).default(20),
  /** Commits read per release; a longer range is cut with a warning saying so. */
  CHANGELOG_MAX_COMMITS_PER_RELEASE: z.coerce.number().int().min(1).max(5_000).default(500),

  /**
   * Where this API is reachable from a browser.
   *
   * Distinct from WEB_BASE_URL, which is the SPA. Needed because an OAuth
   * redirect URI has to match the provider's registration byte for byte, so it
   * cannot be derived from the incoming request's Host — behind a proxy that is
   * whatever the proxy chose to forward, and a mismatch fails the exchange with
   * a message that names neither side.
   */
  API_PUBLIC_URL: z.string().default('http://localhost:3000'),

  /**
   * OAuth for MCP clients (#1352, docs/features/33): an authorization server so
   * a client that speaks the MCP authorization flow (Claude Desktop's and
   * claude.ai's connectors) signs the person in through the browser instead of
   * being handed a key. A ceiling: off, the discovery documents and endpoints
   * 404, `/v1/mcp` sends no `WWW-Authenticate` pointer and existing grants stop
   * resolving. Discovery lives at the origin root, so the proxy must send
   * `/.well-known/oauth-*` to the API (see Caddyfile).
   */
  MCP_OAUTH_ENABLED: boolish(false),

  /**
   * A private Figma OAuth app for the `figma` connector (#557, docs/features/64).
   * Empty client id is the off switch: the setup offers only the personal
   * access token, exactly as before. The redirect URI to register on the app is
   * `${API_PUBLIC_URL}/v1/connectors/figma/callback`.
   */
  FIGMA_OAUTH_CLIENT_ID: z.string().optional().default(''),
  FIGMA_OAUTH_CLIENT_SECRET: z.string().optional().default(''),

  /**
   * Plaud import (#864): the public OAuth client this deployment registered
   * once with `POST https://mcp.plaud.ai/register`, redirect URI
   * `${API_PUBLIC_URL}/v1/plaud/callback`. There is no secret. Empty is the off
   * switch: linking a Plaud account is not offered.
   */
  PLAUD_OAUTH_CLIENT_ID: z.string().optional().default(''),
  /**
   * A private Zoom OAuth app for the notes grant (#1490, docs/features/88 §
   * Ingestion). Empty client id is the off switch: `GET /v1/zoom` answers
   * `available: false` and no authorization URL is minted. The redirect URI to
   * register on the app is `${API_PUBLIC_URL}/v1/zoom/callback`, and the
   * user-level scopes (`recording:read`, `user:read`) are configured on the app
   * in the Marketplace — the authorize URL never carries a `scope`. This is a
   * confidential client, so both halves are required.
   */
  ZOOM_OAUTH_CLIENT_ID: z.string().optional().default(''),
  ZOOM_OAUTH_CLIENT_SECRET: z.string().optional().default(''),

  /**
   * The Zoom app's event Secret Token (#1491, docs/features/88 § Ingestion):
   * the Marketplace app's *Secret Token*, which signs every delivery to
   * `POST /v1/zoom/webhook` (`x-zm-signature` over
   * `v0:<timestamp>:<raw body>`) and encrypts the `endpoint.url_validation`
   * answer. Empty is the off switch: every delivery — the handshake included —
   * is refused as unverifiable. It is not the OAuth client secret: one is the
   * app's identity, the other is its webhook's proof.
   */
  ZOOM_EVENT_SECRET: z.string().optional().default(''),

  /**
   * The Slack app backing the per-person notes grant (#1493,
   * docs/features/88 § Ingestion). Empty client id is the off switch: `GET
   * /v1/slack` answers `available: false` and no authorization URL is minted.
   * The redirect URI to register on the app is `${API_PUBLIC_URL}/v1/slack/callback`,
   * and the user scopes are `files:read` and `users:read` — passed in
   * `user_scope`, because Slack reads `scope` as bot scopes and this app has no
   * bot user. A confidential client, so both halves are required.
   */
  SLACK_CLIENT_ID: z.string().optional().default(''),
  SLACK_CLIENT_SECRET: z.string().optional().default(''),

  /**
   * The Slack app's Signing Secret (#1493, docs/features/88 § Ingestion): it
   * signs every delivery to `POST /v1/slack/events` (`X-Slack-Signature: v0=`
   * over `v0:<timestamp>:<raw body>`) for both the Events API and a slash
   * command. Empty is the off switch: every delivery — the `url_verification`
   * challenge included — is refused as unverifiable. Not the OAuth client
   * secret: one is the app's identity, the other is its requests' proof.
   */
  SLACK_SIGNING_SECRET: z.string().optional().default(''),

  /** Auto mode imports nothing more for a person once this many of their Plaud recordings were imported in a day; a recording they confirm still goes through. */
  PLAUD_AUTO_IMPORT_MAX_PER_DAY: z.coerce.number().int().min(0).max(1_000).default(10),
  /**
   * "Transcribe here" on a Plaud recording is refused once a person's transcribed speech in the workspace over the
   * last 30 days, uploads included, plus the recording, would pass this many minutes. 0 switches it off.
   */
  PLAUD_TRANSCRIBE_MINUTES_PER_MONTH: z.coerce.number().int().min(0).max(100_000).default(120),

  /**
   * GitHub App backing the repository picker (docs/features/30).
   *
   * Empty GITHUB_APP_ID is the off switch, and it is fail-soft in the same
   * spirit as SETTINGS_ENCRYPTION_KEY='': the picker is not offered, and every
   * connector already configured with a personal access token keeps working
   * byte-identically. Nothing here is required to boot, because
   * generate-openapi.main.ts runs this schema with no infrastructure at all.
   */
  GITHUB_APP_ID: z.string().optional().default(''),
  /** The App's URL slug — `https://github.com/apps/<slug>/installations/new`. */
  GITHUB_APP_SLUG: z.string().optional().default(''),
  GITHUB_APP_CLIENT_ID: z.string().optional().default(''),
  GITHUB_APP_CLIENT_SECRET: z.string().optional().default(''),
  /**
   * The App's private key, used to sign the JWT that mints installation tokens.
   *
   * GitHub issues this as a multi-line PKCS#1 PEM, which a .env file cannot
   * hold: `parsePrivateKey` therefore accepts base64 of the whole PEM (what you
   * want in a secrets manager) and a single line with literal `\n` escapes,
   * as well as a real PEM for the case where this arrives from a file mount.
   */
  GITHUB_APP_PRIVATE_KEY: z.string().optional().default(''),
  /**
   * Shared secret for the App-level webhook (docs/features/32).
   *
   * Separate from every connector's own `webhook_secret`, and deliberately so:
   * that one authenticates a repository hook somebody configured per connector,
   * this one authenticates GitHub itself delivering for the whole installation.
   * One App has one secret, so one env var is the honest shape.
   *
   * Empty is the off switch, matching GITHUB_APP_ID: with no secret the
   * endpoint refuses every delivery rather than trusting an unsigned one.
   */
  GITHUB_APP_WEBHOOK_SECRET: z.string().optional().default(''),
  /** Override for GitHub Enterprise Server. The web UI and OAuth URLs derive from it. */
  GITHUB_API_URL: z.string().default('https://api.github.com'),

  /**
   * Tracker handoff status sync (#424): the API-side sweeper that polls
   * trackers, resolves anchors from closed tickets and transitions tickets
   * from resolved anchors. The kill switch: off, tickets are still created by
   * hand but neither side moves the other.
   */
  WORK_ITEM_SYNC_ENABLED: boolish(true),
  /** The sweeper's tick; one tracker connector is polled per tick. */
  WORK_ITEM_SYNC_TICK_MS: z.coerce.number().int().min(1_000).default(15_000),
  /**
   * Ceiling on tickets the handoff rules (workspace settings) create in one
   * tick, across all workspaces. A rule turned on over a backlog of 500 open
   * reports drains it at this pace instead of filing 500 tickets at once.
   */
  WORK_ITEM_AUTOCREATE_MAX_PER_TICK: z.coerce.number().int().min(0).default(20),

  /** Live tracked-entity updates over WebSocket (/v1/events/ws). */
  LIVE_WS_ENABLED: boolish(true),
  /** Server-side tracking configuration: comma-separated event types (exact or 'prefix.*'); '*' broadcasts everything. */
  LIVE_TRACKED_EVENTS: z.string().default('*'),
  /** Max concurrent workspace subscriptions per socket. */
  LIVE_WS_MAX_SUBSCRIPTIONS: z.coerce.number().int().positive().max(64).default(8),

  /**
   * Real-time co-editing of drafts over /v1/collab (#80, docs/features/56).
   * Off is today's behaviour exactly: the socket refuses with 4503 and no
   * Hocuspocus instance or Redis connection is ever created.
   */
  COLLAB_ENABLED: boolish(false),

  /**
   * The Redis read cache (#472, docs/architecture/10-caching.md): scope-free
   * answers only — revision bytes, query embeddings, workspace settings. Off
   * is today's behaviour exactly; on, a Redis failure still falls through to
   * the source. Off until measured on production.
   */
  READ_CACHE_ENABLED: boolish(false),
  /** TTL for a family that names none; every key has one. */
  READ_CACHE_DEFAULT_TTL_MS: z.coerce.number().int().positive().default(3_600_000),
  /** A shared draft is persisted this long after the last edit… */
  COLLAB_STORE_DEBOUNCE_MS: z.coerce.number().int().min(100).default(2000),
  /** …and at least this often while someone keeps typing: the most a crash can lose. */
  COLLAB_STORE_MAX_DEBOUNCE_MS: z.coerce.number().int().min(100).default(10000),
  /** Encoded Y state ceiling per draft. A store above it is refused and the draft's peers are closed (reason `too-large`). */
  COLLAB_MAX_DOC_BYTES: z.coerce.number().int().positive().default(8 * 1024 * 1024),
  /**
   * Open co-editing connections are re-judged this often (credential still
   * live, page still open, edit gained or lost). `acl.changed` re-checks its
   * workspace at once; a plain role change has no event, so this is its bound.
   */
  COLLAB_REAUTH_INTERVAL_SECONDS: z.coerce.number().int().min(5).default(300),
  /** A draft edited since its last checkpoint gets a MinIO copy at most this often (recovery, not hot state). */
  COLLAB_CHECKPOINT_INTERVAL_MINUTES: z.coerce.number().int().min(1).default(15),
  /** Checkpoint versions kept per draft; older ones are deleted. */
  COLLAB_CHECKPOINT_KEEP: z.coerce.number().int().min(1).default(20),
  /** A draft with nothing unpublished and untouched this long is dropped; it reseeds on next open. Never one with unpublished changes. */
  COLLAB_DRAFT_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),

  /**
   * Minimum level written to stdout (stderr in the MCP process, whose stdout is
   * the JSON-RPC transport). Declared here so a typo fails boot, but note the
   * asymmetry: the entrypoints build their logger *before* DI exists, so they
   * read process.env.LOG_LEVEL directly. This schema is the validation for that
   * read, not its source.
   */
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  /**
   * Render records as coloured, human-readable lines instead of JSON.
   *
   * Defaults to on outside production — and, like LOG_LEVEL, the entrypoints
   * read process.env directly because the logger is built before DI exists.
   * Declared here so a typo fails boot rather than silently picking a side.
   */
  LOG_PRETTY: boolish(process.env.NODE_ENV !== 'production'),
  /**
   * Directory for the backtest JSONL stream — one file per service per day.
   *
   * Optional on purpose: unset means <repo root>/logs, resolved from the
   * observability package's own location rather than process.cwd(). The API and
   * the SSR server start in different directories, so a cwd-relative default
   * split a single browser → SSR → API trace across two separate files.
   */
  LOG_DIR: z.string().optional(),
  /**
   * Persist error-level records to ops_events. The stdout stream is unaffected
   * either way; this only controls whether errors are also queryable in SQL.
   */
  OPS_SINK_ENABLED: boolish(true),
  /** Days ops_events rows are kept; the worker's OpsRetentionSweeper deletes older ones (#1240). */
  OPS_EVENTS_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  /**
   * Days audit_logs rows are kept (#1251). 0 (the default) keeps them forever, so an install that never
   * sets it loses nothing; otherwise the API's AuditRetentionSweeper deletes older rows once an hour.
   */
  AUDIT_RETENTION_DAYS: z.coerce.number().int().min(0).default(0),
  /**
   * Write the backtest event stream (search / ai / ingest) to LOG_DIR. Separate
   * from LOG_LEVEL on purpose: these are measurements, not diagnostics, and a
   * full corpus re-index emits tens of thousands of them.
   */
  OPS_JSONL_ENABLED: boolish(true),
  /**
   * Count Prisma operations per HTTP request onto the `http.request` event
   * (`queries`, `queryMs`), for N+1 hunting (#1242). Off by default: it wraps
   * every operation in a client extension.
   */
  OPS_QUERY_COUNT_ENABLED: boolish(false),

  /**
   * Chat bots (issue #71). Off: the webhook answers 404, settings are still
   * editable so a bot can be prepared, and the reaper does not run.
   */
  CHAT_ENABLED: boolish(false),
  /** A question still unanswered after this long is failed, and its placeholder says so. */
  CHAT_ANSWER_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(120),
  /** Source links printed under one answer. */
  CHAT_MAX_SOURCES: z.coerce.number().int().min(0).max(10).default(5),
  /** How long a link code sent by the bot stays redeemable. */
  CHAT_LINK_CODE_TTL_MINUTES: z.coerce.number().int().positive().default(15),
  /**
   * Questions one person may ask the bots in a minute. A ceiling: the next one
   * gets a "slow down" reply and no model call.
   */
  CHAT_RATE_LIMIT_PER_USER_PER_MINUTE: z.coerce.number().int().positive().default(10),
  /**
   * How often subscribed groups are checked for news (phase 3). Instant
   * delivery is "within one tick"; a digest is due on the first tick past its
   * window.
   */
  CHAT_DIGEST_TICK_MS: z.coerce.number().int().min(5_000).default(60_000),
  /**
   * The Bot API host. Overridable for a self-hosted Bot API server or a proxy,
   * which a deployment that cannot reach api.telegram.org directly needs.
   */
  TELEGRAM_API_BASE_URL: z.string().url().default('https://api.telegram.org'),
  /**
   * Allow a self-hosted messenger (Time) on a private/loopback address. An
   * in-house Time server is the usual deployment, but a URL typed into a
   * settings form is also the classic SSRF shape, so the default refuses it.
   * Mirrors CONNECTOR_ALLOW_PRIVATE_URLS.
   */
  CHAT_ALLOW_PRIVATE_URLS: boolish(false),
  /**
   * How often the API compares its open Time websockets with the enabled bots
   * (phase 4): a bot saved, switched off or given a new token is picked up
   * within one tick. Reconnects after a drop do not wait for it.
   */
  CHAT_SOCKET_SYNC_MS: z.coerce.number().int().min(1_000).default(15_000),
  /**
   * Harvesting a chat thread into captures (#82). Off: `capture` in a chat is
   * answered with a notice and no thread is read.
   */
  HARVEST_ENABLED: boolish(true),
  /** Messages of one thread the harvester reads, at most: the root and the newest replies. */
  HARVEST_MAX_MESSAGES: z.coerce.number().int().min(2).default(200),
  /** Harvests one person may start in an hour, counted from their `harvest` AI usage rows. */
  HARVEST_RATE_PER_HOUR: z.coerce.number().int().min(0).default(10),
  /** Telegram: messages forwarded to the bot this many seconds before `/capture` are the thread. */
  HARVEST_FORWARD_WINDOW_SEC: z.coerce.number().int().min(10).default(120),
  /** Days a listening Telegram group's messages are kept, masked, for a harvest to read. */
  CHAT_LISTEN_TTL_DAYS: z.coerce.number().int().min(1).default(7),
  /**
   * Automatic harvest (#340): the ceiling over each binding's switch. Off, no
   * thread is harvested by the sweeper whatever a binding asks for, and the
   * settings page says so. HARVEST_ENABLED=false turns it off too.
   */
  HARVEST_AUTO_ENABLED: boolish(true),
  /** Kept messages a listening thread needs, since its last automatic harvest, before it is due. */
  HARVEST_AUTO_MIN_MESSAGES: z.coerce.number().int().min(2).default(8),
  /** Minutes without a new kept message before a listening thread is due. */
  HARVEST_AUTO_QUIET_MINUTES: z.coerce.number().int().min(1).default(60),
  /** Automatic harvests one binding may run per sweeper tick (one model call each). */
  HARVEST_AUTO_MAX_PER_TICK: z.coerce.number().int().min(0).default(1),
  /**
   * Searchable chat (#339): the ceiling over each binding's switch. Off, no
   * binding can be made searchable and nothing new is kept; what was kept
   * still expires on time.
   */
  CHAT_SEARCH_ENABLED: boolish(true),
  /** Days a searchable group's messages are kept, at most; a workspace may only shorten it. */
  CHAT_SEARCH_RETENTION_DAYS: z.coerce.number().int().min(1).default(90),
  /** Messages in one indexed window of a thread, at most. */
  CHAT_SEARCH_WINDOW_MESSAGES: z.coerce.number().int().min(2).default(20),
  /** Minutes of silence in a thread that start a new window. */
  CHAT_SEARCH_WINDOW_GAP_MIN: z.coerce.number().int().min(1).default(30),
  /** Minutes a thread must be quiet before its last, not yet full window is indexed. */
  CHAT_SEARCH_SETTLE_MIN: z.coerce.number().int().min(0).default(10),
  /** Seconds between the worker's chat indexing ticks. */
  CHAT_SEARCH_TICK_SEC: z.coerce.number().int().min(5).default(60),

  /**
   * Interface + API language (docs/features/18). Also the fallback whenever a
   * request carries no ?lang=, no kn_lang cookie and no usable Accept-Language,
   * and the language worker-generated prose defaults to. Must keep a default:
   * scripts/generate-openapi.main.ts runs this validation with no infra.
   */
  I18N_DEFAULT_LOCALE: z.enum(['en', 'ru']).default('en'),
});

export type Env = z.infer<typeof envSchema>;

function smtpUrlHasUserinfo(url: string): boolean {
  try {
    const parsed = new URL(url);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

/**
 * The schema keys the environment set, as the last `validateEnv` saw them —
 * what the admin console's configuration view calls source `env` (#1237).
 * Captured here because nothing later can tell: @nestjs/config writes the
 * validated values, defaults included, back into `process.env`.
 */
let providedKeys: ReadonlySet<string> = new Set();
export function providedEnvKeys(): ReadonlySet<string> {
  return providedKeys;
}

/** Fail-fast env validation, plugged into @nestjs/config `validate`. */
export function validateEnv(config: Record<string, unknown>): Env {
  providedKeys = new Set(Object.keys(envSchema.shape).filter((key) => config[key] !== undefined));
  // #1143: production's default for an unset line is the closed one.
  if (config.NODE_ENV === 'production' && config.AUTH_REQUIRE_VERIFIED_EMAIL === undefined) {
    config = { ...config, AUTH_REQUIRE_VERIFIED_EMAIL: true };
  }
  const parsed = envSchema.safeParse(config);
  if (!parsed.success) {
    throw new Error(`Invalid environment:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  }
  // #1093: the insecure branch is never the one an omission picks.
  if (parsed.data.NODE_ENV === 'production') {
    if (parsed.data.AUTH_MODE === 'none' && !parsed.data.AUTH_ALLOW_NONE_IN_PRODUCTION) {
      throw new Error(
        'Invalid environment:\n  AUTH_MODE: is none (every request a platform admin) under NODE_ENV=production — set AUTH_MODE=api-key, or AUTH_ALLOW_NONE_IN_PRODUCTION=true to mean it',
      );
    }
    if (parsed.data.AUTH_ECHO_TOKENS) {
      throw new Error('Invalid environment:\n  AUTH_ECHO_TOKENS: returns reset and verification tokens to anonymous callers; refused under NODE_ENV=production');
    }
  }
  // Opting into SMTP without a server would otherwise boot, then fail every send.
  if (parsed.data.MAIL_TRANSPORT === 'smtp' && !parsed.data.MAIL_SMTP_URL) {
    throw new Error('Invalid environment:\n  MAIL_SMTP_URL: required when MAIL_TRANSPORT=smtp');
  }
  // nodemailer would silently prefer the URL's userinfo — refuse rather than pick one.
  if (parsed.data.MAIL_SMTP_USER && smtpUrlHasUserinfo(parsed.data.MAIL_SMTP_URL)) {
    throw new Error('Invalid environment:\n  MAIL_SMTP_USER: set, but MAIL_SMTP_URL also carries credentials — keep one');
  }
  return parsed.data;
}

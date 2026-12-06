# 88 — Notes: a personal knowledge resource, owned by a person

Issue [#1391](https://github.com/hrustalq/knowledge/issues/1391), phase 0 of [#1390](https://github.com/hrustalq/knowledge/issues/1390)
(milestone [Voice notes #12](https://github.com/hrustalq/knowledge/milestone/12)).

This document is the phase-0 decision record. It fixes the model every later phase stands on — storage, credentials,
deletion, the index — and writes no code, migration or route. Phases 1–8 cite it instead of re-deciding.

## What

A **note** is something a person wants to remember: a thought on a walk, a customer call, an error seen while
debugging. It is created from a transcript or from audio, it may name pages, files and URLs, and it is read by
its owner from a coding agent, a support bot or the web — from any of that person's workspaces, or from none.

A note is **not a page and not a memo**:

- a page is workspace knowledge: indexed, searchable, citable, publishable, and governed by `AccessScope`;
- a memo (doc [68](68-memos.md)) is a *project holding*: `workspace_id` and `project_id` are required, every read is
  one workspace, and its only consumer is its uploader inside that project.

A note outlives both. Deleting a project, leaving a workspace or deleting the workspace itself leaves the note
readable by its owner, because none of them is its container.

## Why

Every content row in the platform is workspace-scoped today. `AccessScope` is one workspace, `SearchService` takes
one `AccessScope`, `GraphService` applies one workspace predicate, `llms.txt` enumerates workspaces, and an API key
is either pinned to a workspace or unpinned. A note fits none of that: it must be readable from any workspace, survive
the death of the project it mentions, and never become visible to the workspace's admins or to a platform admin —
`principal.isAdmin` is `users.is_admin`, and `requireRole` returns before the membership lookup for it, which makes a
platform admin an implicit admin in every workspace. Any model that stores a note under a workspace inherits at
least one of those behaviours, and undoing it after rows and vectors exist is expensive.

The rest of the milestone (phases 1–8) builds on the model below: the row ([#1392](https://github.com/hrustalq/knowledge/issues/1392)),
audio ([#1393](https://github.com/hrustalq/knowledge/issues/1393)), the auditor ([#1394](https://github.com/hrustalq/knowledge/issues/1394)),
REST/MCP ([#1395](https://github.com/hrustalq/knowledge/issues/1395)), the web library ([#1396](https://github.com/hrustalq/knowledge/issues/1396)),
ingestion ([#1397](https://github.com/hrustalq/knowledge/issues/1397), [#1398](https://github.com/hrustalq/knowledge/issues/1398))
and the release gate ([#1399](https://github.com/hrustalq/knowledge/issues/1399)).

## The rule

> **`notes.owner_id` is the ACL.** `workspace_id` and `project_id` are optional references — where the note is filed
> and which workspace the auditor should start from — never ownership. A read is `owner_id = the caller's userId`,
> narrowed by the credential's pin. There is no admin bypass: a platform admin reading another person's note gets the
> same bare 404 a stranger gets. A note is indexed in its own owner-scoped index and appears in no workspace surface.

## Model

### The row

```prisma
/// A person's note. `owner_id` is the ACL; the two refs are filing hints and
/// carry no rights (docs/features/88).
model Note {
  id          String  @id @default(uuid()) @db.Uuid
  /// users.id. No FK (house policy) — the dev principal has no users row.
  ownerId     String  @map("owner_id") @db.Uuid
  /// Optional reference, never ownership: null = unfiled. No FK.
  workspaceId String? @map("workspace_id") @db.Uuid
  /// Optional reference, never ownership. No FK.
  projectId   String? @map("project_id") @db.Uuid

  /// When the thing happened (a walk, a call), not when the row was made.
  occurredAt  DateTime? @map("occurred_at") @db.Timestamptz

  title       String
  /// NOTE_SOURCES: manual | audio | plaud | zoom | slack | webhook.
  source      String  @default("manual")
  /// The source system's id; (owner, source, external_id) is the ingestion key.
  externalId  String? @map("external_id")

  /// NOTE_STATUSES: draft → transcribing → indexing → ready | failed.
  status      String  @default("draft")
  stage       String?
  error       String?

  /// NoteSegment[] — masked before it is written (one masker per note).
  transcript     Json?
  language       String?
  /// NoteParticipant[] — what the source system said about who was in the room;
  /// detail only, null when none.
  participants   Json?     @map("participants")
  summary        String?  // the recap, written by note-auditor
  errorAnalysis  Json?    // { wentWrong, cause, fix, findingIds }
  durationSeconds Int?    @map("duration_seconds")

  /// NoteAuditScope — { mode: 'all' | 'projects' | 'none', projectIds? }.
  /// The field is #1409's; this fixes its shape. Null reads as all.
  auditScope    Json?    @map("audit_scope")

  /// `users/{ownerId}/notes/{id}/source.<ext>`; kept after a purge so the
  /// delete path never has to guess it.
  audioKey      String?   @map("audio_key")
  audioPurgedAt DateTime? @map("audio_purged_at") @db.Timestamptz
  contentType   String?   @map("content_type")  // the format's own, never the client's claim
  sizeBytes     Int       @default(0) @map("size_bytes")

  /// The audit's lease and last successful pass (the note-auditor sweeper's shape).
  auditClaimedAt DateTime? @map("audit_claimed_at") @db.Timestamptz
  auditedAt      DateTime? @map("audited_at") @db.Timestamptz
  /// The workspaces a capped pass did not read (string[]), so a partial audit
  /// reports itself partial. Written by note-auditor (#1394).
  auditSkipped   Json?     @map("audit_skipped")

  locale    String   @default("en")
  createdAt DateTime @default(now()) @map("created_at") @db.Timestamptz
  updatedAt DateTime @default(now()) @updatedAt @map("updated_at") @db.Timestamptz

  /// One note per source record per person. NULLs never collide.
  @@unique([ownerId, source, externalId])
  @@index([ownerId, createdAt])
  @@index([ownerId, workspaceId])
  @@index([status])
  @@map("notes")
}
```

- **No FK on `owner_id` or `workspace_id`** — house policy (no FK on a user or workspace column), and it is what lets
  the `AUTH_MODE=none` principal own rows and a note outlive the workspace it names. `project_id` has no FK for a
  different reason: clearing it is a *product* rule that must also fire on a project **move**, which a foreign key
  never sees — see *Deletion*, case 3.
- **`owner_id` is a plain column, not a membership.** A note is not shared, delegated or transferable; sharing is out
  of scope for the milestone (umbrella, *Out of scope*).
- **`title` is the note's own.** It is never a page's title and never appears in a merge-request description
  (doc 68's rule for memos: a reviewer who cannot open the note learns nothing from the MR).
- **The status lifecycle mirrors memos**, so `noteProgressFor` can be the same derivation later: a transcript-first
  create lands `ready`; an audio note starts at `draft` → `transcribing` and lands `ready` when its transcript is
  written (#1426). `indexing` is the note index's own step (#1395): a transcript create and a transcription settle are
  inserted or written `indexing`, their chunks are written, and the flip to `ready` follows whatever the vector store
  answered — the lexical leg needs nothing but the stored transcript, so a failed embed costs recall, never the note.
  `ready` is the only state a reader searches; `failed` keeps `stage`. A recording-link note fetches its bytes in the
  worker while still `draft`; a failure there keeps `stage: 'fetching'` and is not retryable (the link was never stored),
  while a failed transcription keeps `stage: 'transcribing'` and is what `retry` resumes.

Two children carry the parts that are queried rather than read whole:

```prisma
/// A page, URL or file a note names (#1390: references are first-class).
model NoteReference {
  id        String  @id @default(uuid()) @db.Uuid
  noteId    String  @map("note_id") @db.Uuid
  /// 'mentioned' (extracted from the transcript) | 'audit' (found by note-auditor).
  origin    String
  /// NOTE_REFERENCE_KINDS: page | url | file.
  kind      String
  /// The note's own words for it — never the page's title.
  label     String
  /// The transcript segment the mention sits in; null for an audit find.
  segmentIndex Int?  @map("segment_index")
  documentId   String? @map("document_id") @db.Uuid
  revisionId   String? @map("revision_id") @db.Uuid
  url          String?
  createdAt    DateTime @default(now()) @map("created_at") @db.Timestamptz

  @@index([noteId])
  @@index([documentId])
  @@map("note_references")
}

/// One thing note-auditor found, always inside ONE workspace (#1390).
model NoteFinding {
  id        String  @id @default(uuid()) @db.Uuid
  noteId    String  @map("note_id") @db.Uuid
  /// The workspace the pass ran in. Required: a finding with no workspace is a
  /// finding nobody can re-check.
  workspaceId String @map("workspace_id") @db.Uuid
  projectId   String? @map("project_id") @db.Uuid
  documentId  String? @map("document_id") @db.Uuid
  /// The head the quote was taken from; the page may have moved since.
  revisionId  String? @map("revision_id") @db.Uuid
  /// NOTE_FINDING_KINDS: relevant | contradiction | stale-reference | gap | resource.
  kind        String
  /// Verbatim page text. It is the workspace's content, not the person's — see Deletion.
  quote       String?
  segmentIndex Int   @map("segment_index")
  createdAt   DateTime @default(now()) @map("created_at") @db.Timestamptz

  @@index([noteId])
  @@index([workspaceId])
  @@index([documentId])
  @@map("note_findings")
}
```

A `NoteJob` outbox row (the `IngestionJob` shape: `status`, `attempts`, `error`, claim by status) is written in the
same transaction as a note write that has work to do — from phase 2's transcription on. Phase 1 writes the row and
nothing else. Chunk text lives in the note index, not in a second PG table: `notes.transcript` is the truth and the
index is derived from it.

### Refs are references, and what that means in practice

`workspace_id` and `project_id` answer one question each: *where is this filed* (the `/notes` library's filter, a
pinned key's scope) and *which workspace does the audit start from*. They grant nothing:

- a note filed to workspace W is still readable after the owner's membership in W ends;
- a workspace admin of W cannot read it, list it or find it in search;
- deleting W or its project clears the reference (see *Deletion*), never the row.

Filing a note to W takes `requireRole(principal, W, 'viewer')` — the reference must point somewhere the person can
read, or it would be a workspace id leaking into their own data. A project reference is checked with
`canSeeProject`. Reads do not re-check membership: the note is the owner's, and a workspace they left is still a
place their note was filed. The library therefore names a project only when the reader can still open it, and a
withheld name is not the note's data: the row says only that the note is filed.

**A note is masked before it is stored, on every path.** One `createMasker()` per note, over the whole transcript, so
a value said twice keeps one placeholder — the memo rule (doc 68, `stitchTranscript`), moved one step earlier for a
pushed transcript. The index, the auditor, the recap and the error analysis therefore all rest on masked text: a
spoken credential never reaches a model, a vector or a search result.

### Audio and object layout

Audio lives at `users/{ownerId}/notes/{noteId}/source.<ext>` — **outside** the `workspaces/{ws}/` prefix, because a
note is outside the workspace. `StorageService.noteObjectKey(ownerId, noteId, name)` is the one key builder.

This is a deliberate second namespace. `avatars/` already holds bytes that belong to a person rather than a
workspace; `users/` groups the families that do (`notes` now, anything personal later) and is left alone by
`purgePrefix('workspaces/{ws}/')`. Two consequences, both owned by later phases:

- **workspace teardown never touches it** — correct, and it means audio for a deleted workspace's notes survives with
  the note;
- **nothing purges it on account deletion** — because no account-deletion route exists (see *Deletion*, row 1). The
  prefix is named here so the inventory that lands with that route has a first entry rather than a rediscovery.

Storage rules are memo rules, reused: presigned PUT, size re-read from the bucket at finalize, the stored content type
is the format's own (`NOTE_FORMATS`, never the client's claim), and a versioned purge on delete and on retention.

### The index

A note is not in page search, and the reason is structural rather than a filter: it has no `Document` row and no
`Document` vertex, so `SearchService`, `GraphService` and every `AccessScope`-shaped reader cannot see it even by
mistake.

Its own index, `NoteSearchService`, has two legs:

- **lexical** — PostgreSQL full-text over `notes.transcript` (`GIN (to_tsvector('simple', transcript::text))`). The
  `simple` configuration on purpose: a note may switch language mid-recording, and the platform never translates
  (doc 68).
- **vector** — `NoteChunk` vertices in ArcadeDB, one per chunk, stamped `ownerId` and `noteId`, embedded with the
  deployment's `EMBEDDING_*` (the page recipe, not a second one).

Fused with RRF, the page shape. Chunks are built from **whole segments**, never mid-segment, so a hit always cites a
`segmentIndex` the transcript has — the same invariant `readMemoProposals` enforces for memos.

`noteFilterFor(scope)` is the required parameter on every index call, the twin of `documentFilterFor`:

```ts
export interface NoteScope {
  ownerId: string;
  /** The key's pin, or null for every workspace of the owner (unfiled included). */
  workspaces: readonly string[] | null;
}
```

The vector predicate is a prefilter only. **PG has the final say**: every hit is re-read through `noteFilterFor` before
it reaches a response, so a stale vertex can never widen a scope.

#### Where a note must never appear

| surface | why it cannot |
| --- | --- |
| `GET /v1/search`, MCP `knowledge_search`, the search widget | reads `Document` vertices under one `AccessScope`; a note has neither |
| Ask (`/v1/assistant/ask`), `knowledge_context` (doc 81) | both retrieve through page search / pack pages, memories and terms; a note is none of the three |
| `llms.txt`, `llms-full.txt`, a page's `.md` | `AiReadableService` enumerates workspaces → projects → documents |
| relation graph, `knowledge_get_workspace_graph`, `knowledge_find_relations`, `knowledge_find_similar`, graph layers and communities | notes write no `RelationEdge`, no entity row and no `Document` vertex; a mention is a `note_references` row, not an edge |
| published sites, share links (`kp_`), sitemap, custom domains | every public route resolves a `documents` row or a site snapshot; there is no public note surface |
| exports (zip / html / pdf / docx) | the exporters take documents; a note is not in their input |
| knowledge health, dead pages, verification, analytics (`page_views`, `search_queries`) | all are document queries. Note searches are **not** written to `search_queries`: a personal query is not workspace analytics, and phase 8 may add a personal counter keyed by owner instead |
| workspace teardown | purges `workspaces/{ws}/` and rows carrying `workspace_id`; a note's audio is under `users/`, and its row is filed as a *reference* (see below) |

The one adjacency worth naming: `knowledge_capture_note` **already exists** (`captures` toolset, doc 50) and captures a
*page* as a merge request. It is unrelated, and the notes tools must not reuse the name. A note is created by
`knowledge_create_note`.

## Auth

### No workspace, so no `@Access`

`TokenAuthService.resolve` already answers the whole question: it returns `principal.userId` from the session row or
the key's owner row, with no workspace involved. Notes therefore need no new credential and no new token type — what
they need is a route shape that does not pretend a workspace exists.

- Notes routes carry **no `@Access`** and no `:workspaceId` path segment. `@Access` would resolve a workspace through
  `AclGuard`, and there is none to resolve; the repo's rule for that case is an explicit assertion
  (`assertCanSeeUser` is the precedent), which here is `notes.require(principal, id)`.
- They are **not `@Public`**, with one deliberate exception: the global `AuthGuard` still runs, so a missing or revoked
  bearer is a 401 and a disabled account is refused (`accountDisabled`). The signed ingestion route of phase 6 is
  `@Public` and verifies its HMAC inside the handler — the shape every webhook in this repo has, because a signed
  caller holds no bearer to check — with a per-owner, per-source key held in `note_ingest_keys` and sealed with
  `SETTINGS_ENCRYPTION_KEY`.
- One predicate decides availability: `notesEnabled(principal)` — the env ceiling AND the person's own switch. It is
  read **on execution**, like every permission here, and it 404s. The controller calls `assertEnabled()` first in every
  handler (the `git` module's shape), and `McpService` asks the same predicate when it settles the tool list.

### The second opt-in is the person's

`NOTES_ENABLED` is the server ceiling. The product switch is a **per-person** row, `note_settings (user_id unique,
enabled boolean)`, default off, toggled by the person themselves (`PATCH /v1/me/notes`), and reported on `GET /v1/me`
as `notesEnabled`. The umbrella names the second opt-in and assigns its shape to this phase — *"the product switch is
decided in phase 0"* — so the row, the route and the field are the decision, not scope.

Why not a `WorkspaceFeature`: a workspace switch would let an admin of one workspace hide a person's notes that have
nothing to do with that workspace, and the `/notes` library has no selected workspace to read a switch from. Doc 77's
"`disabled_features` is the only switch" is a rule about *workspace sections*; a note is not a section. The person's
row is also where phase 8 puts personal quotas and retention when they stop being env constants, instead of a second
boolean on `users`.

With either switch off: every notes route 404s, `MCP_TOOLSETS.notes` is not offered, and memos behave exactly as today.

### The scope predicate

```ts
// notes/note-scope.ts — one rule, read by REST, MCP and the index.
export function noteScopeFor(principal: Principal): NoteScope {
  const pin = principal.apiKey?.workspaceId ?? null;
  return { ownerId: principal.userId, workspaces: pin ? [pin] : null };
}

// The PG predicate the index prefilter is checked against.
export const noteFilterFor = (s: NoteScope) =>
  ({ ownerId: s.ownerId, ...(s.workspaces ? { workspaceId: { in: [...s.workspaces] } } : {}) });
```

`workspaces: null` means "all of the owner's notes, unfiled included" — a session, a personal key, the dev principal.
A pin means exactly the notes filed to that workspace.

**A pinned key does not see unfiled notes.** This is the sharp edge of the matrix and it is deliberate: a key minted
for one workspace is handed to a client that works in that workspace, and it must not become a way to read the whole
personal archive (CLAUDE.md: *an API key only narrows*). If a client needs unfiled notes, it needs an unpinned key —
which is a decision the person makes once, not one a workspace admin makes for them.

### Key matrix

`read` = get, list, search, and the stored recap/error analysis. `write` = create, rename, file, delete. `re-audit` =
run the auditor again (it spends and writes findings).

| credential | read | write | re-audit | what it sees |
| --- | --- | --- | --- | --- |
| session `ks_` (incl. the `kn_token` cookie) | ✅ | ✅ | ✅ | all of the person's notes |
| `AUTH_MODE=none` dev principal | ✅ | ✅ | ✅ | notes owned by the stub id; `isAdmin` buys nothing over a real person's notes |
| `kn_` key, `write`, unpinned | ✅ | ✅ | ✅ | all, unfiled included |
| `kn_` key, `write`, pinned to W | ✅ | ✅ (filing forced to W) | ❌ 403 | only notes filed to W |
| `kn_` key, `read`, unpinned | ✅ | ❌ `apiKeyReadOnly` | ❌ 403 | all; no write verb |
| `kn_` key, `read`, pinned to W | ✅ | ❌ `apiKeyReadOnly` | ❌ 403 | only notes filed to W |
| `kn_` key, `capture`, unpinned | ✅ | ❌ `apiKeyCaptureOnly` | ❌ 403 | all. A note is not a capture: `capture` lifts to editor only on `{ capture: true }` calls, and no notes route says it |
| `kn_` key, `capture`, pinned to W | ✅ | ❌ `apiKeyCaptureOnly` | ❌ 403 | only notes filed to W |
| `kn_` key with `toolsets` (MCP-only, #945) | ✅ | ✅/❌ by `scope` | by `scope` | REST: 403 `apiKeyMcpOnly` at `TokenAuthService.resolve`, before any notes code. MCP: only if `notes` is in its list |
| `ko_` OAuth access token (#1352) | ✅ | ✅/❌ by the grant's `scope` | by `scope` and pin | MCP-only for the same reason; the grant row carries the same `scope`/`workspaceId`, so it narrows exactly like a key. Notes add no new grant dimension — the consent screen is where a person sees that a client gets their personal data |
| `purpose: 'install'` key (#1371) | ❌ | ❌ | ❌ | 403 `apiKeyInstallOnly` at `resolve` — refused everywhere but the installer routes |
| `kt_` URL ticket | ❌ | ❌ | ❌ | notes routes accept no `?token=`: a URL outlives the request (doc 71's rule), and every notes client can send a header |
| `kp_` share link, published site | ❌ | ❌ | ❌ | no public note surface exists; share links resolve documents |
| `kscim_` SCIM token | ❌ | ❌ | ❌ | a credential for provisioning, never a principal |
| disabled account | ❌ | ❌ | ❌ | `accountDisabled` on both resolution paths; `principalFor` refuses background work |

Three consequences written down because they are easy to get wrong later:

1. **The pin is a scope, not a default.** A DTO that names another workspace with a pinned key is a 403
   (`apiKeyWorkspace`), never a silent rewrite to the pin; a DTO that names none is filled with the pin.
2. **A pinned key cannot re-audit.** The auditor reads every workspace the owner can read; a key pinned to W that
   triggered it would let its holder read W2's page titles and quotes through `GET /v1/notes/:id` — a scope escape
   through a job. A re-audit needs `workspaces: null` (session, unpinned `write` key). This is the one verb a personal
   key has and a pinned one does not.
3. **A `capture` key reads and never writes.** Making it an author of notes would turn a key minted to stage captures
   into a writer of the person's private archive.

`WRITE_TOOLS` (`mcp-tools.ts`) gains `knowledge_create_note` and `knowledge_reaudit_note`, so a read-only key is not
offered them at all and `readOnlyHint` stays honest. They do **not** join `CAPTURE_TOOLS` — that list exists for
agent-memory writes and is disjoint from `WRITE_TOOLS` on purpose.

### Route sketch

No route carries a workspace id in its path. Each is `@Returns`-typed and its handler starts with `assertEnabled()` and
`noteScopeFor(principal)`.

| route | verbs | what |
| --- | --- | --- |
| `POST /v1/notes` | write | create from a transcript, a reserved recording or an `https` recording link (`audioUrl`, fetched once by the worker, never stored on the note), phase 2: title, `source`, `externalId`, optional `workspaceId`/`projectId`/`participants`/`auditScope` |
| `GET /v1/notes` | read | the owner's library, cursor-paged; filters `workspaceId`, `projectId`, `status`, `unfiled` (filed nowhere; `unfiled` with a filing filter is a 400); never selects `transcript` (the list's `omit`) |
| `GET /v1/notes/:id` | read | the note, `references[]` with absolute links, `findings[]` grouped by workspace, `summary`, `errorAnalysis`, `progress`, and `audioAvailable` — true when a player can fetch bytes now (a key set, not purged, not a `draft`) |
| `GET /v1/notes/search` | read | the owner-scoped index; `?q&limit&workspaceId`; returns notes with the citing `segmentIndex` |
| `PATCH /v1/notes/:id` | write | `{ title?, workspaceId?, projectId?, auditScope? }` — rename, file or unfile, narrow the audit; `projectId: null` unfiles |
| `DELETE /v1/notes/:id` | write | row + children + vectors + audio versions |
| `POST /v1/notes/:id/retry` | write | a note that failed at `transcribing` transcribes again; any other state is a 409 |
| `POST /v1/notes/:id/re-audit` | write, unpinned | queue the audit again |
| `PATCH /v1/me/notes` | session | `{ enabled }` — the person's own switch |
| `POST /v1/notes/:id/audio`, `…/audio/finalize`, `GET …/audio` | write / write / read | phase 2; the memo reserve → presigned PUT → finalize shape, and a 302 to a presigned GET |
| `POST /v1/notes/ingest` | `@Public` + HMAC, phase 6 | signed, idempotent external ingestion, signature verified inside the handler (the repo's webhook shape) — the one notes route outside the bearer model; the caller sends `X-Knowledge-Key-Id`, `X-Knowledge-Timestamp` and `X-Knowledge-Signature: sha256=<hex>` over `<timestamp>.<raw body>`. Body: `title`, `source`, `externalId` required; `occurredAt`, `participants`, `projectId`, `auditScope` optional; exactly one of `transcript` / `audioUrl` |

An unknown id, another person's id and an id outside a pinned key's scope all answer the **same bare 404** with no
title — the memo rule, and for the same reason: confirming existence is a leak.

### Ingestion

An external system pushes a note without a bearer: `POST /v1/notes/ingest` is the one notes route that is `@Public`.
The global `AuthGuard` would refuse a caller holding no session before the handler could look at a signature, so the
handler is the door — the shape every webhook in this repo has. The route carries `@ApiExcludeEndpoint()` and is
absent from the OpenAPI document and the generated client, like the connector webhooks: it is a machine caller's
route, and this section is its contract.

**The credential.** `note_ingest_keys` holds one key per **owner and source**: the source it may write, the owner's
`label`, a recognition `prefix`, the secret sealed with `SETTINGS_ENCRYPTION_KEY` in the slot naming its own row (so a
copied envelope does not decrypt), `last_used_at` and `revoked_at`. The plaintext is 32 random bytes as base64url,
shown exactly once in the mint and rotate answers; the list answers prefixes, never a secret or its envelope. Mint,
rotate, revoke and list are **session** routes under `/v1/me/notes/ingest-keys` — a `kn_` key cannot mint one, or a
key would outlive the revocation of the key that created it. Phase 7 mints none: a key's secret is shown once and
never returned, so an internal adapter has nothing to re-sign a later delivery with. The adapters call the same
`NotesService.create` this route calls, as the owner's principal — one ingestion path, and no `note_ingest_keys` row.

**The delivery.** Three headers, and one signed string:

| header | value |
| --- | --- |
| `X-Knowledge-Key-Id` | the key row's id (a UUID) |
| `X-Knowledge-Timestamp` | epoch seconds |
| `X-Knowledge-Signature` | `sha256=<hex>` — HMAC-SHA256 under the key's secret over `<timestamp>.<raw body>` |

The comparison is constant-time and it is made over the **raw** body: the bytes signed and the bytes sent are the
same, which is why re-serialising a parsed body cannot pass. The stamp is inside the signed string, so a captured
body cannot be replayed under a fresh one, and a stamp more than 300 s from now is refused on either side.

**The body.** `title` (≤ 300), `source` (`NOTE_INGEST_SOURCES`) and `externalId` (≤ 200) are required; `occurredAt`
(ISO 8601), `participants` (≤ 40 names, each ≤ 200 characters), `projectId` (a project the owner can read) and
`auditScope` are optional; exactly one of `transcript` (1–2000 segments) and `audioUrl` (≤ 2048, `https`) is
required. The raw body is capped at `NOTE_INGEST_MAX_BYTES` (1 MiB), and `source` must be the key's own — a `zoom`
key cannot write `slack` notes.

**Idempotency.** `(owner, source, externalId)` is unique: a second delivery of the same source record answers 202 with
the first delivery's `Location` and note id, writes no second row and queues no second audit. That is why
`externalId` is required here; a caller with no source record of its own uses `POST /v1/notes`, where a duplicate is a
409.

**Answers.**

| status | when |
| --- | --- |
| 202 | `{ noteId }` and `Location: /v1/notes/:id` — the first delivery and every replay |
| 400 | validation; `error.note.oneSource` (both sources); `error.note.ingestSource` (the body's source is not the key's); the four link refusals — `urlInvalid`, `urlNotHttps`, `urlUnresolved`, `urlPrivate`; `error.project.notFound` |
| 401 | every failure of the credential: an unknown id, a revoked key, a damaged envelope, a bad signature and a stale stamp answer one status and one message, so a stranger learns nothing about which ids exist |
| 404 | the owner's notes switch is off — `NOTES_ENABLED` or their own `note_settings` row — because for that owner the route does not exist |
| 413 | the raw body is over `NOTE_INGEST_MAX_BYTES` |
| 429 | a fixed-window counter per key and per owner + source (`NOTE_INGEST_RATE_PER_MIN`, default 60), with `Retry-After` |

The order of the checks is part of the contract: the size, then the signature, then the two counters, then the
source, then the create, then the audit. The counters run on a verified delivery only, and they count it even when
the body is refused afterwards — a caller cannot spend a key's budget on deliveries that never became notes.

**What a delivery becomes.** A transcript delivery is masked, stored, indexed and lands `ready`, and it is **audited
once**: the create claims the note's audit lease and queues one `audit` job, unless the body says
`auditScope: { mode: 'none' }`. An `audioUrl` delivery starts `draft` with one `transcribe` job carrying the link; the
worker fetches it, and a successful fetch moves the note to `transcribing`. A failed fetch keeps `stage: 'fetching'`
with `status: 'failed'` and a readable `error`, and it is **not** retryable — the link was never stored, so
`POST /v1/notes/:id/retry` answers 409 `error.note.notRetryable`. A note that failed at `transcribing` is the one a
retry resumes.

**The adapter door (phase 7, #1491).** A provider adapter mints no key and posts nothing to this route: Zoom's
app-level subscription delivers `recording.completed` to `POST /v1/zoom/webhook` — outside `/v1/notes`, `@Public` and
`@ApiExcludeEndpoint`, with the app Secret Token's signature (`x-zm-signature: v0=<hex>` over
`v0:<x-zm-request-timestamp>:<raw body>`, HMAC-SHA256 under `ZOOM_EVENT_SECRET`, constant-time, a stamp more than
300 s from now refused) as the whole authentication, and `endpoint.url_validation` answered with
`{ plainToken, encryptedToken }` and nothing stored. The recording becomes one note through `NotesService.create` as
the grant holder's principal: `source: 'zoom'`, `externalId` the meeting instance's UUID (a recurring meeting's second
instance is a second note), the topic cut to the contract's 300 characters as the title, `start_time` as
`occurredAt`, and the host as the one participant — Zoom names no attendee roster in the event. A `TRANSCRIPT`
recording file (VTT) is fetched with the payload's `download_token` when Zoom sends one, else with the grant's access
token, parsed into segments with its `<v Name>` speakers, and the bearer lives in memory only. A recording with no
`TRANSCRIPT` file is fetched as its `M4A` through the same `audio` create a person's upload uses (bounded by
`MEMO_MAX_BYTES`, reserved, PUT, finalized) and transcribed by `NotesProcessor`; a host nobody connected, a
switched-off owner, a recording with neither a transcript nor an `M4A`, a file over the cap and a download Zoom refuses
stay **202 with nothing**, never a 4XX: Zoom retries a failed delivery, and none of these can become a note by
retrying. A replay answers the first note's id, writes no row and claims no audit. `ZOOM_EVENT_SECRET` empty refuses
every delivery, the handshake included, and is the off switch. Slack's app-level Request URL delivers `file_shared`
and `/note` to `POST /v1/slack/events` — outside `/v1/notes` as well, `@Public` and absent from the OpenAPI document —
with the app Signing Secret's signature (`X-Slack-Signature: v0=<hex>` over `v0:<x-slack-request-timestamp>:<raw
body>`, HMAC-SHA256 under `SLACK_SIGNING_SECRET`, constant-time, a stamp more than 300 s from now refused) as the
whole authentication over the Events API's JSON and a command's urlencoded body alike, and `url_verification`
answered with `{ challenge }` and nothing stored. A shared `.vtt` or `.txt`/`.md` file or a `/note` body becomes one
note with `source: 'slack'` as the sharer's principal — `externalId` the file's id, so a re-share replays, while a
command has none, and a command's text over 3 000 characters is refused in the reply, never truncated — and a share
from a person with no grant is 200 with nothing.

The Zoom and Slack rows in the **Personal connections** group on the Connections tab of `/settings/connectors`
(#1595) are the only user of these routes: `POST /v1/zoom/check` and `/v1/slack/check` read the
account back through the stored grant and answer `{ ok, accountLabel, message }` — `ok: false` for a refused or
lapsed token, never a 5XX — so a person can prove the grant still works without leaving the app.

### MCP

`MCP_TOOLSETS.notes` — a toolset with **no `feature`**, because no workspace section owns it. A section-less toolset is
offered whenever the key's toolset list allows it and `notesEnabled(principal)` is true; there is no workspace to ask,
and no `offSections` entry can switch it off.

| tool | role | note |
| --- | --- | --- |
| `knowledge_create_note` | write | joins `WRITE_TOOLS` |
| `knowledge_list_notes` | read | |
| `knowledge_get_note` | read | carries `references`, `findings`, `summary`, `errorAnalysis` |
| `knowledge_search_notes` | read | the only note search; `knowledge_search` never includes notes |
| `knowledge_reaudit_note` | write | joins `WRITE_TOOLS`; refused for a pinned key |

No delete over MCP: it is destructive and has no undo, so it stays on REST where a person is looking at the thing.

Each handler calls `guard.notes(principal, 'read' | 'write')`, the twin of `guard.ws` — it builds the `NoteScope`,
refuses a `capture`/`read` key for a write, and returns 404 for another owner. Every note text a tool returns is
wrapped `wrapUntrusted(…, 'note')`; the transcript is what a third party said.

## Cross-workspace audit

`note-auditor` (a new agent key, `purpose: review`, `surface: background`, read tools only, not in
`RUNNABLE_AGENTS`) reads the note against what its owner can read. The shape:

- **Enumeration.** `workspace_members` rows for the owner with `role != 'guest'` — the `WORKSPACE_READER` rule, because
  `requireRole(viewer)` refuses a guest and an audit "within" a workspace a person only holds page grants on is not a
  workspace pass. `audit_scope` narrows the set first: `all` (or null) = every membership; `projects` = only the
  workspaces holding one of `projectIds`, and inside them only those projects; `none` = the note is never audited.
  Each id is checked with `canSeeProject` **at write** and again **at each pass**, so a project the owner lost access
  to drops out of the audit instead of failing it — and the note is not edited to forget it. Ordered: the filed
  workspace first, then the owner's memberships newest-first, capped by `NOTE_AUDIT_MAX_WORKSPACES` (default 10).
  Skipped workspaces are stored on the note (`notes.audit_skipped`), so a partial audit says it is partial instead of
  implying it read everything.
- **One pass, one workspace.** Each pass is its own `agent_runs` row — `workspace_id` = that workspace,
  `subject_key = note:<id>`, `trigger: 'manual'`, running as the owner through `principalFor` — with its own
  `PermissionService.scopeFor(principal, workspaceId)`. **No prompt ever carries text from two workspaces**; findings
  are merged into the note afterwards, each tagged with the workspace its pass ran in.
- **The error analysis is note-level, and one pass owns it.** Findings stay per workspace, but
  `notes.error_analysis` (`{ wentWrong, cause, fix, findingIds }`) is written by the pass in the note's **filed**
  workspace — the same pass that supplies the summary, else the first pass in plan order for an unfiled note — with
  `findingIds` the ids of that pass's own `note_findings` rows (the model cites note lines, and the write maps them),
  and a later pass that answers none clears the column, because it means “the last successful pass's analysis”.
- **What a finding stores:** `workspace_id` (required), `document_id`, `revision_id` (the head the quote came from),
  `quote` (verbatim page text), `segment_index` (the note line it answers), `kind`. A finding with no `document_id`
  (a gap) still has its workspace.
- **Nothing is invented.** A page id reaches a finding only if a tool returned it in that pass *and* the owner can open
  it (`canSee`), the rule `readMemoProposals` enforces for memos. A URL is stored as a URL; a file mention keeps its
  label and gains a page id only when exactly one page the owner can open carries that path — zero matches, or
  several, leave it a file.
- **Re-checked on read, never trusted as stored.** `findingStateFor(freshScope, finding, document)` derives one of
  four states: `current` (page opens, head is the cited revision), `outdated` (page opens, head moved — the quote is
  from an older revision), `archived` (page opens, is archived), `withheld` (page gone, or the owner may no longer open
  it — no link, no quote, no title). `withheld` is the one that matters: a person removed from a workspace must not keep
  reading its pages through their own note. Scopes are built once per request and cached, like `scopeFor` everywhere.
- **Re-audit replaces, per workspace.** `deleteMany({ noteId, workspaceId })` then insert, in one transaction, so a
  second pass never doubles a finding and a workspace the owner has left loses its findings on the next run.
- **A filed note may propose pages; an unfiled note never does.** A filed note's findings enter the memo publish path
  unchanged (`AgentFindingsService.propose` → `MemoPublishSweeper`'s shape, `editor` re-checked at open time, MR
  attributed to the owner). An unfiled note's findings are read-only. The auditor itself writes no page.
  Only a `contradiction` or a `stale-reference` proposes, because `propose` rewrites exactly one cited page and must
  have one to rewrite: `relevant` is agreement, a `resource` is a link and a `gap` names no page at all. The request
  carries no line of the note — the kind and the page's own quote, since a merge request is readable by everyone who
  may view the page — and the note line reaches only the model that drafts the rewrite. It opens once per settled
  set: the latest succeeded pass in each workspace, marked on the run like a memo's `published_at`, so a re-audit of
  the same set opens nothing twice while a later audit may propose again once the earlier request merged or closed.

## Deletion

Six cases, plus the one that falls out of a cross-workspace audit.

| event | note row | transcript, summary, findings | references | vectors (`NoteChunk`) | audio | runs / MRs |
| --- | --- | --- | --- | --- | --- | --- |
| **person deleted** | kept, unreadable (no delete route exists — see below) | kept | kept | kept | **kept: nothing purges `users/`** | kept |
| **workspace deleted** | kept; `workspace_id`/`project_id` nulled | kept, except findings of that workspace (deleted) | into it read `withheld` | kept — the index is owner-scoped and no workspace purge reaches it | kept | kept |
| **project deleted** | kept; `project_id` nulled | findings citing its documents deleted; summary kept | into it read `withheld` | kept | kept | kept |
| **note deleted** | deleted | deleted | deleted | deleted by note id | every version purged | runs and MRs stay |
| **audio retention expired** | kept | kept | kept | kept | every version purged, `audio_purged_at` stamped | kept |
| **page archived** | kept | findings unchanged | read `archived` (still open) | kept | kept | kept |
| *owner leaves a workspace* | kept | next pass drops that workspace's findings; until then they read `withheld` | `withheld` | kept | kept | kept |

**1 · Person deleted.** There is no account-deletion route. `users.disabled_at` is the only offboarding the platform
has (SCIM's `deleteUser` de-provisions one workspace, it does not delete the account). So today a person is disabled,
never deleted: every credential is refused (`accountDisabled`), `principalFor` refuses their background work, and their
notes stay — unreadable, unowned by any workspace, untouched. That is correct for *disable* and is exactly why the
delete case cannot be left implicit: `users/{ownerId}/` is outside every existing sweep, and a note row has no
workspace to be deleted with. **Phase 1 files `Note`, `NoteReference`, `NoteFinding` and `NoteJob` in a
`USER_TEARDOWN` inventory with the same spec discipline as `WORKSPACE_TEARDOWN`** — every Prisma model with an
`owner_id`/`user_id` must be filed there, or the spec fails — so the first route that deletes an account (whenever it
lands) cannot orphan them. The audio prefix gets its entry at the same time.

| model | `WORKSPACE_TEARDOWN` | why |
| --- | --- | --- |
| `Note` | `reference` (new) | the row survives the workspace; its refs are nulled |
| `NoteReference` | `platform` | carries no `workspace_id`; it lives and dies with the note, so teardown must not touch it |
| `NoteFinding` | `workspace` | carries `workspace_id` and a verbatim quote from it |
| `NoteJob` | `platform` | carries no `workspace_id`; it is the note's work, not the workspace's |

A model in none of them fails `workspace-teardown.inventory.spec.ts`, and that is the point of writing the four down
before the tables exist: phase 3 cannot add `note_findings` without choosing a disposition for it.

**2 · Workspace deleted.** `WORKSPACE_TEARDOWN` gains a disposition — the union already holds five (`workspace`,
`audit`, `page`, `parent`, `platform`), so `reference` is the sixth: the row carries a nullable `workspace_id` and
*survives*, with that column nulled (and `project_id`, when it points into the workspace).
`workspace-teardown.inventory.spec.ts` currently allows only `workspace` / `audit` / `page` for a table with
`workspace_id`; allowing `reference` is the schema change phase 1 ships, and the spec must also require the teardown
step to be a nulling `UPDATE`, never a delete. `Note` is filed `reference`.

`NoteFinding` is filed `workspace` and deleted with it — because a finding carries a **verbatim quote of a page in that
workspace**. Teardown's promise is that a deleted workspace's content is gone; a quote outliving it would break that
promise through a row that is not a page. `NoteReference` carries no quote, so it stays and reads `withheld`.

**3 · Project deleted.** `ProjectsService.repointMemoSettings` (`projects.service.ts:78`) is the one place that
re-points rows naming a project, and it runs on all three paths — an empty project deleted (:322), a cascade (:365)
and a **move** (:423). Notes join it: `notes.project_id` follows a move and goes null on a delete, and the
`workspace_id` the row still carries follows the same rule (a project moved to another workspace would otherwise leave
a stale filing). `ProjectCascadeService` then deletes the `note_findings` whose `document_id` is among the documents it
is cascading — the same reasoning as workspace teardown, one level narrower (a project's pages are the project's
content). References keep the old `document_id` and read `withheld`; the note's own transcript, summary and analysis
stay.

**4 · Note deleted.** One transaction: `note_findings`, `note_references`, `note_jobs`, the row, then the index's
vectors by note id and `purgeObjectVersions` for the audio. Idempotent (a `deleteMany` guarded on the id); a second
DELETE is a 404. The `agent_runs` rows it produced stay — they are history, and they must be **stricter than a memo's**:
`ai/run-privacy.ts`'s `PRIVATE_PREFIXES` are read by `seesEveryRun`, which returns true for a platform admin, so a
`memo:` run is admin-readable today. A `note:` run holds page quotes and the note's analysis, and *The rule* says no
admin bypass, so phase 3 adds the prefix with its own predicate — the owner or the dev principal, never `isAdmin` —
read by `privateRunWhere`, `mayReadRun` and `runFrameAddress` alike. Merge requests a filed note opened stay, as a
memo's do; their links then 404.

**5 · Audio retention expired.** `NoteRetentionSweeper` (worker, `Ticker` + `exclusive`, the
`MemoRetentionSweeper` shape) purges every version of the audio of a settled note (`ready`/`failed`) older than
`NOTE_AUDIO_RETENTION_DAYS` and stamps `audio_purged_at`. Transcript, findings and the index survive; a note without
audio is a note. `0` keeps audio. A reservation never finalized is dropped after a day. The default is **90** days, not
a memo's 30: a memo is a meeting someone will write up this month, a note is a recording its owner may want to hear
again — and the env is the operator's ceiling either way.

**6 · Page archived.** Nothing is deleted. Archive is a visibility default, not an access boundary (doc 39): a mentioned
page still opens, so its reference reads `archived` and keeps its link; a finding resting on it reads `archived` and
keeps its quote. The next audit simply does not find it — search drops archived pages unless asked — and replaces that
workspace's finding set, which is how an archived page's finding leaves without a delete verb.

## Rejected options

| option | why not |
| --- | --- |
| **A per-user hidden workspace** (one private workspace per person; notes are documents in it) | It hands the notes to that workspace's admins — and to a platform admin, who is an implicit admin everywhere (`requireRole` returns before the membership lookup for `principal.isAdmin`) — the opposite of the rule. Every workspace member list, admin console page, health rollup and `llms.txt` hub would have to learn to hide one workspace per person. Teardown would delete the notes with the workspace — the exact opposite of the requirement. It also multiplies the tenant model (members, money, ceilings, `workspace_settings`) by the user count for storage that has no members and no billing. |
| **Nullable `workspace_id`/`project_id` on `memos`** | A memo's required project is load-bearing: `readMemoProposals` needs a project to propose into, `MemoPublishSweeper` opens the merge requests there, and `ProjectDeletionCounts.memos` plus `ProjectCascadeService` count and cascade it. Nullable columns rewrite those paths and still leave the memo a project holding with no references, no audit and no index — a second product wearing the first's table. The umbrella keeps memos unchanged. |
| **A note as a `documents` row with owner-only visibility** | `documents.project_id` is required and `path` is a tree; page search, Ask, `llms.txt`, relations, exports, publishing and health all read `Document` rows and their graph vertices. Owner-only visibility would need a fourth dimension inside `visibilityWhere`/`visibilitySql`/`canSee` (three spellings pinned to each other), a fake project or a nullable `project_id` that breaks the tree, moves and the cascade — and the note would still be canonical knowledge by existing: indexed, citable, publishable, exportable. A row that must be excluded from ten surfaces is worse than a row that is in none. |
| **A note as a memory-bank unit** (reuse the owner-only Hindsight banks, doc 80) | Banks are agent-written memories on the Hindsight wire: recall/reflect/retain, no transcript, no segments, no references, no audio, no citations. A note is a document-shaped object with evidence; stored as a memory it would be an opaque blob, and extending the wire would distort it. It would also make notes depend on `MEMORY_ENABLED` and `MemoryAccessService`, a second ACL for the same row. |

## Operations

The feature ships as env constants, additive migrations, three per-owner quotas and one platform-admin read:

- **Env, all defaulted; the feature switch off**: `NOTES_ENABLED` (false), `NOTE_AUDIO_RETENTION_DAYS` (90),
  `NOTE_AUDIT_MAX_WORKSPACES` (10). Audio format and length ceilings reuse the memo block
  (`MEMO_MAX_BYTES`, `MEMO_MAX_MINUTES`) — one speech pipeline, one ceiling — while retention is personal and gets its
  own name. `TRANSCRIPTION_*` is read unchanged.
- **Migration**, phase by phase, each additive and nullable and none needing a backfill: `notes` in #1407;
  `note_settings` with the person's switch in #1408; `note_jobs` with transcription in #1393; `note_references`,
  `note_findings` and the note's own `audit_claimed_at` / `audited_at` / `audit_skipped` columns with the auditor in
  #1394; the GIN index on `notes.transcript` with search in #1395, and `notes.error_analysis` with the error analysis
  it stores in #1448. Every one survives a rollback.
- **`AiUsageOperation`** gains `note-audit`; transcription keeps `transcription`. Spend is the owner's:
  `ai_usage.workspace_id` is nullable since #1426, and a note's row carries the note's workspace when it is filed,
  NULL when it is not — so an unfiled note's spend appears in no workspace's usage report. `assertWithinBudget`
  runs against a filed note's workspace before its transcription; an unfiled note has no workspace budget and is
  gated by the owner's personal quota below. The re-audit spends the same per-owner run bucket.
- **Teardown**: `Note` joins `WORKSPACE_TEARDOWN` as the new `reference` disposition (with the spec change), and all
  four note models join `USER_TEARDOWN` (new, spec-enforced, each with the disposition the table in *Deletion 1*
  names) whether or not the account-deletion route exists yet.

### Quotas

Three budgets per owner, each env-defaulted and enforced before anything is written:

| env | default | window | counts |
| --- | --- | --- | --- |
| `NOTE_QUOTA_NOTES_PER_DAY` | 50 | rolling 24 h | notes created |
| `NOTE_QUOTA_AUDIO_MINUTES_PER_MONTH` | 600 | rolling 30 days | recorded minutes |
| `NOTE_QUOTA_AUDIT_RUNS_PER_DAY` | 300 | rolling 24 h | `note-auditor` runs started |

`0` turns a bucket off. A call over one is refused **before** the work starts — `429` with
`{ statusCode, message, reason, limit, retryAfterSec }`, `reason` one of `note-quota-notes`,
`note-quota-audio`, `note-quota-audit` — so a refused create writes no note, reserves no recording and queues no
job, and a refused re-audit queues no pass; the refusal bills nothing. An automatic audit is never refused by the
runs bucket: the pass reads the workspaces that fit and the rest are recorded on the note as
`notes.audit_skipped`, so a partial audit says it is partial. The limits are per person, never per workspace, so
filing a note neither spends nor refunds anyone else's budget.

### Retention

`NOTE_AUDIO_RETENTION_DAYS` (90) is the operator's ceiling and the only retention knob: audio older than it is
purged (every version) and `audio_purged_at` stamped, while the note, its transcript and its audits are kept until
the note is deleted. This milestone ships no per-person override — one would sit in `note_settings` beside
`enabled`, never replace the ceiling. The deletion matrix above is the full answer for every other case.

### The admin read

`GET /v1/admin/notes` (`@PlatformAdmin()`, `no-store`) answers how the feature is behaving over a window of `hours`
(1–720, default 24), aggregates only: notes by `NOTE_STATUSES`, `note-auditor` runs with the empty-audit rate and the
nearest-rank p95 duration, failed `note_jobs` and the stage each failed note stopped at, and `note-audit` spend as
one `{ micros, currency }` per currency. It reads the tables above and carries no note id, title, transcript or
quote — *The rule*'s "no admin bypass" holds for a count as much as for a page. A note's own progress is already in
the library list (`status`/`stage`), so there is no second web surface. While `NOTES_ENABLED` is off the route answers
the same bare 404 every notes route gives, and the ceiling is the only switch it reads: the caller's own
`note_settings` row decides a library, not the feature's health.

## Open questions

None that reopen the model. These are phase-level knobs and are listed so nobody mistakes them for gaps:

- **The retention default (90) and a per-person override below the ceiling — answered by phase 8: no.** No
  settings control ships in this milestone: `NOTE_AUDIO_RETENTION_DAYS` (90) is the operator's ceiling, and a
  later override would sit in `note_settings` beside `enabled`, not replace the ceiling;
- whether delete is ever offered over MCP — today: no;
- the exact chunk size and RRF weights — phase 1, tuned against the note corpus, not decided blind;
- sharing a note with another person, comments, mentions — explicitly out of scope for the milestone.

## How phase 1 starts

Each acceptance criterion of #1391 maps to a section above; a reviewer signs off by checking the mapping, not by
re-reading the milestone.

| acceptance criterion | where |
| --- | --- |
| the chosen model and the rejected ones with reasons | *The rule*, *Model*, *Rejected options* |
| a schema sketch and a route/key sketch, no migration | *The row*, *Route sketch*, *Key matrix*, *MCP* |
| the deletion matrix covers all six cases | *Deletion* — six rows plus the leaving-a-workspace row |
| the key matrix covers every credential shape | *Key matrix* — session, dev, read/capture/write, pinned and unpinned, MCP-only, OAuth, install, ticket, share, SCIM, disabled |
| phase 1 can start without reopening the model | *Open questions* holds only knobs |

Phase 1 (`#1392`) may therefore begin at the row: `notes`, `note_jobs` and the owner-scoped read routes, with the
`USER_TEARDOWN` inventory and the `reference` disposition shipped alongside — the two things that are cheap now and
expensive after rows exist.

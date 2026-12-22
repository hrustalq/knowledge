# 52 — API reference: OpenAPI and AsyncAPI specs as documents

Issue [#78](https://github.com/hrustalq/knowledge/issues/78), shipped as nine
PRs (#258–#265 and the one carrying this document). Teams documented an API
twice: the spec lived in the repository, and the prose about it lived here.
Use-case and endpoint pages named operations as free text, so nothing noticed
when an operation was renamed, removed or made stricter.

Now a spec is a document like any other, with revisions, branches, merge
requests and permissions, and every operation in it is a graph entity. Pages
link to operations, a merge request on the spec says which of its changes
break clients and which pages they affect, and the drift check
([35](35-pr-drift-check.md)) compares the spec with the routes the code
declares.

## What

- **A spec kind.** `documents.kind` is `page` (the default), `openapi` or
  `asyncapi`. OpenAPI 3.0, 3.1 and Swagger 2.0 (upgraded to 3.1 on read) are
  accepted, and so are AsyncAPI 2.x and 3.x, as YAML or JSON. A spec is
  created inline (`POST /v1/documents` with `kind` and `content.format`
  `yaml` | `json`), from the spec editor, or by repo sync. It is validated
  before the page exists and again at finalize. A spec that does not validate
  is a 422 (`code: UNPROCESSABLE`) with the validator's messages in
  `details.issues`.
- **Operations as entities.** Ingestion stores one `api_operations` row per
  operation or channel per revision and writes `document -DESCRIBES-> op:…`
  (or `channel:…`) for each. Search, BM25 and the assistant read the spec
  through a markdown projection, with no code of their own.
- **A reference reader.** `/documents/:id` on a spec renders `ApiReferenceView`
  in place of the page canvas. OpenAPI shows the overview and servers above
  a single operation with its parameters, bodies, responses, schema trees
  and examples. Path, query, header and cookie parameters appear in separate
  groups. An operation can override a path parameter by name and location.
  Authentication lists alternatives and scopes, including anonymous access
  when an operation clears inherited security. Request bodies show declared
  examples by media type. Selecting an example leaves the Try draft alone.
  Select a response status and media type to compare the schema with the
  declared example. The reader distinguishes a missing example from a
  response without a body. Changing status resets the media type.
  Only the selected operation loads linked pages. Changing the operation
  or revision replaces the detail and keeps late results out of the new view.
  AsyncAPI keeps expandable channel cards grouped by tag, with their messages.
  The **Operations** widget indexes both formats. For OpenAPI, `?op=<entityKey>`
  opens an operation. Choosing one in the index updates the URL and keeps the revision.
  Reload, Back and Forward restore the selection. Older links with the method
  appended to the key still work. If a revision drops the operation, the
  reader waits for indexing, then offers the first available operation and
  keeps the original link until you choose another.
  When the rail sits below the document or is hidden, **Operations** opens
  the OpenAPI list in a drawer above the selected request. Dismiss it to keep
  reading, or choose a request to jump to its heading. Search and tag choices
  survive resizing. Reopening the drawer brings the current row into view.
  With the keyboard, use **Search operations** before the detail to jump
  to the open rail. In the drawer, Tab stays inside and Escape returns to
  **Operations**. Choosing a request or navigating Back or Forward focuses
  its heading. Shift+Tab from there returns to the search shortcut or the
  drawer button. Use the arrow keys to change response status. If a revision
  removes the request, focus moves to the notice and Tab reaches the offered
  replacement when one is available.
  Search by method, path, summary or any tag.
  Results stay under the first tag, with untagged operations last. A filter
  or collapsed group that hides the selection leaves a shortcut to it above
  the list. Clearing the filter restores the previous folds and scroll position.
  **No matching operations** applies only to the filter. While a revision
  indexes, the reader waits for its operation list. An indexed spec with
  no operations and a revision that failed indexing have separate messages.
- **Code samples and try-it.** Every HTTP operation shows cURL, JavaScript
  `fetch`, Python `requests` and Go `net/http`. A Postman-style console sends
  the request from the browser, or through an opt-in proxy that is off by
  default.
- **Linking.** A page links an operation through **Link API operation** in
  page settings, an API block's **Link to spec**, or `relations:` in
  frontmatter. All three write the same entity key. A fan-out workflow step
  can tag items with operations, and the endpoint draft under each item
  declares `DESCRIBES` on its operation.
- **A classified diff.** Between any two revisions of a spec, every change is
  one rule from a closed catalogue, `breaking`, `non-breaking` or `info`. It
  is shown in the revision compare and in a merge request's **API changes**
  tab, with the pages that link each changed operation.
- **A merge gate.** A workspace can refuse to merge a breaking change until an
  admin acknowledges it.
- **Repo sync.** Markdown / Git and Codebase connectors sync spec files named
  by globs. After the first sync, every change to a spec arrives as a merge
  request.
- **Spec ↔ code drift.** The sentinel compares a synced OpenAPI spec with the
  routes the repository declares, on a pull request or on demand.

## The rules

**The key.** `op:<slug>:<METHOD> <path>` for an HTTP operation,
`channel:<slug>:<address>` for an AsyncAPI channel, built by
`operationEntityKey` / `channelEntityKey` (`@knowledge/contracts/api`). Path
parameters fold to `{}` **inside `normalizeEntityKey`**, for `op:` and
`channel:` keys only. Every writer calls that function, so a page whose
frontmatter names `op:billing-api:GET /users/{userId}` lands on the vertex the
spec wrote for `/users/{id}`. The canonical form is lower-case with whitespace
kebabed: `op:billing-api:get-/users/{}`.

**The slug.** `apiSpecSlug(x-knowledge-key ?? info.title)`, pinned on
`documents.spec_slug` at the first indexed revision. A later title edit does
not move it. Only an `x-knowledge-key` on the default-branch head re-pins it;
a branch revision with a new key shows its operations under that key without
moving the live entities first.

**The owner.** A spec has no frontmatter, so `x-knowledge-relations` (root,
else `info`) stands in for its `relations:` (#519): same shape, same reader,
written as `frontmatter` edges on the spec document. That is how a spec says
which `service:` or `component:` its operations belong to
([doc 63](63-graph-layers.md#membership-between-layers)). It is not API
surface: the spec diff ignores it.

**Matching in a diff.** Operations match by what a client calls: method plus
folded path, or channel address plus action. Never by array index and never by
entity key. Reordering parameters, renaming a path parameter (matched by
position), changing a header's case or re-pinning the slug is no change.

**Severity.** `API_CHANGE_RULES` (`@knowledge/contracts/api/diff`), 23 rules:

| Severity | Rules |
| --- | --- |
| breaking | `operation-removed`, `required-param-added`, `param-became-required`, `param-type-changed`, `request-body-required`, `request-property-required-added`, `property-type-changed`, `enum-value-removed`, `response-status-removed`, `response-property-removed`, `security-requirement-added`, `channel-removed`, `message-payload-field-removed` |
| non-breaking | `operation-added`, `optional-param-added`, `param-removed`, `response-status-added`, `security-requirement-removed`, `channel-added` |
| info | `operation-deprecated`, `enum-value-added`, `response-property-added`, `message-payload-field-added` |

Breaking means a client written against the old spec can fail against the new
one. A request-side removal is not breaking, because a server ignores what it
no longer reads. A response-side addition is only info.

**The gate.** `breakingBlocks(policy, diff, mr)` is true when the policy is
`block`, the diff from merge base to source head has a breaking change, and
there is no current acknowledgement. The panel, the merge widget and `merge()`
read that one predicate.

**Drift.** Routes match operations by method and folded path, so `:id`,
`{id}` and `{userId}` are one path. One leading prefix (such as `/v1`) may sit
between the two sides: the one that aligns them best, and none on a tie. A spec
`HEAD` is served by a route `GET`, and a spec `OPTIONS` is never reported
missing. `missing-in-spec` is judged against every spec of the repository and
filed under the spec whose paths share the longest lead with the route. When
no route is read at all, the result is "not compared", never "every operation
missing".

## Decisions

**A spec is a document, not a new store.** Branches, merge requests, history,
compare and page permissions come for free. `kind` defaults to `page`, so the
column reproduces today with no backfill. `api_operations` is a projection of
a revision, deleted and recreated with that revision's ingestion like
`upsertRevisionChunks`; it exists so the rail, the picker and the MR panel are
SQL reads instead of a re-parse.

**Ingestion branches on the kind, not the content type.** A `text/yaml` body
would pass the old content-type check and then be read as prose. The worker
renders a markdown projection (one `##` per tag, one `###` per operation,
parameters, body and responses as GFM tables, a cycle-safe schema walk) and
hands it to the unchanged split → chunk → embed → graph → fulltext path. That
is why searching an operation summary finds the spec with no new search code.
The revision is stored as `source.yaml` / `source.json` under
`application/vnd.oai.openapi+…` or `application/vnd.aai.asyncapi+…`
(`StorageService.sourceObjectName`).

**`extractor: 'spec'`, not `'explicit'`.** Explicit edges are document-level
and always live. A branch revision of a spec would then publish its operations
into the live graph before the merge. `spec` joins
`REVISION_SCOPED_EXTRACTORS` beside `frontmatter` and `inferred`, so it follows
the live projection, and the frontmatter replace never wipes it.

**`@scalar/openapi-parser` for OpenAPI, an in-house reader for AsyncAPI.**
Scalar validates 2.0, 3.0 and 3.1 as written, upgrades to 3.1 and dereferences
internal `$ref`s. No fetch plugin is passed, so a remote `$ref` is a
validation error and never a request (a test spies on `fetch`).
`@asyncapi/parser` was too heavy for the worker image; AsyncAPI 2.x and 3.x go
through a small reader on js-yaml with the same normalize and dereference.

**`GET /v1/api-specs/:id` keeps internal `$ref`s.** A recursive schema
dereferences to a cyclic object, which JSON cannot carry. The reader resolves
refs one hop at a time (`entities/api-operation/model/api-spec.ts`) and marks a recursive type instead
of following it. `GET /v1/documents/:id/content` returns a spec verbatim,
because gray-matter would take a YAML `---` for frontmatter.

**A custom renderer, not `@scalar/api-reference`.** Scalar's reference was
about 49 MB unpacked with 27 dependencies, has no Russian, brings its own
theme, and its built-in client sends requests around the proxy and the ACLs.
The operation model is ours either way. Cards follow Swagger UI's opblocks in
the panel ramp (GET note, POST tip, PUT warning, PATCH important, DELETE
caution), because emerald, amber and red belong to the indexing lifecycle
(DESIGN.md's Reserved Signal Rule). One set of rules in `editor.css`
(`.kn-op`, `.kn-api`, `[data-kn-api]`) styles the spec card, the API block and
its rendered markdown. Washes onto the card mix `in oklab`: the light `--card`
is `oklch(1 0 0)`, and an oklch mix turned the blue GET wash pink.

**One request model for samples and try-it.** `sampleRequestFor`
(`@knowledge/contracts/api/samples`) builds a `SampleRequest` from the spec.
Each language printer reads it, and `resolveSampleRequest` fills the
credential slots at send time, so the sample and the sent request cannot
drift. It lives in contracts because the REST route and the MCP tool print
the same samples. Credentials appear only as environment variables (`$TOKEN`,
`process.env.TOKEN`, `os.environ['TOKEN']`, `os.Getenv("TOKEN")`). An
`x-codeSamples` / `x-code-samples` entry wins per language and is labelled as
the author's.

**Browser-direct by default; the proxy guards the request, not the client.**
Sending from the reader's browser uses their own network and credentials, so
it is safe for us; when the target refuses CORS, the console says so. The
proxy (`ApiTryService`) checks, in order:

1. The mode: the workspace's `api_try_proxy_mode`, clamped to
   `API_TRY_PROXY_MODE` (default `off`, which refuses before anything else is
   read). The settings page shows both the mode asked for and the mode in
   force.
2. A per-person rate limit in Redis (`PublicRateLimiter`, fails closed).
3. The body cap, 256 KB (`API_TRY_MAX_REQUEST_BYTES`).
4. The target: a concrete server of **the revision being viewed**, and a path
   matching one of that revision's operation templates. A free-form server
   variable is its default, never a wildcard.
5. The workspace's source policies (feature [25](25-web-research.md)):
   `allowlist` reaches only hosts they allow, `open` any public host they do
   not block. One host list, not two. `SourcePolicyService.decide` takes
   `{ allowPrivate }` so the proxy reads `API_TRY_ALLOW_PRIVATE_URLS`.
6. `safeFetch` with the DNS lookup pinned in the connection, so a name that
   rebinds to a private address at dial time is refused. `redirect: 'manual'`:
   a 3xx is returned, not followed. The response body is capped and returned
   `truncated`.
7. Headers: `Set-Cookie` is dropped from the response; `Cookie`, `Host`,
   hop-by-hop and `X-Forwarded-*` are not forwarded, and `droppedHeaders`
   lists what was dropped.
8. The audit row: method, host and path template. Never headers or bodies.

It needs the editor role and is not an MCP tool: an agent must not be able to
fire arbitrary HTTP through us. Only **Send request** starts a request.
The selected operation holds its draft and credentials in memory. Selecting
a different operation or revision discards them and the response, even on
back or forward navigation. Leaving the console cancels the client wait for
a pending request. A request that reached its server may still take effect.
Opening a request panel or signing out clears legacy `kn_try:` session keys.

**Linking writes an ordinary relation.** The picker adds an `IMPLEMENTS` row
with the canonical key. A linked API block carries `data-kn-op`;
`readApiOperationRefs` (`common/relations.ts`) reads it as an `IMPLEMENTS`
fact in the frontmatter class, replaced per revision and scoped to the branch
like `relations:`. Only `op:` / `channel:` keys count, so a block cannot make a
page implement a service. A linked block keeps only the author's summary and
renders parameters, body and responses live from the spec's head. When the
operation leaves the spec, it says so instead of going stale. No new edge type
was needed: `DESCRIBES`, `IMPLEMENTS` and `DEPENDS_ON` already covered it.

**Workflows gain an input, not a step kind.** `ai.generate` is offered the
operations the source page links, or a spec's own when the run is against a
spec, read under the run's audience scope and wrapped untrusted (origin
`spec`). An item's `operationKey` survives only if it was offered. The
`ai.draft` below it reads that operation's projection section and declares
`DESCRIBES` first and deterministically, whatever the model proposed.
`WORKFLOW_STEP_KINDS` is unchanged.

**The diff is cached by version.** `ApiSpecDiffService` caches in
`revision_diffs` under `api-semantic-v1`. The version is part of the format,
so a rule change cannot serve stale verdicts. Schemas are walked side by side
with a depth cap and a visited set, because dereferenced specs are cyclic.

**The ack is pinned to the source head.** The issue chose one column,
`breaking_ack_by`. Three shipped (`_by`, `_at`, `_revision_id`), because an ack
that survived a later push would let an author add breaking changes after an
admin approved the first ones. A push makes the ack stale (`ack.current:
false`) and the gate closes again. The policy is a sparse
`workspace_settings.api_breaking_change_policy` with no env ceiling; `null` is
`warn`, which never refuses a merge.

**Every synced spec change is a merge request, in every sync mode.** The first
sync creates the page. After that a change opens an MR with the conflict
reason `spec-changed` on a `spec/<run>-…` branch, including in `review` and
`step` runs, unlike the repo wiki. A sync that wrote the page directly would
get around the breaking-change gate. A newer change to the same file
supersedes the open MR (`SUPERSEDING_CONFLICT_REASONS`, shared with
`regenerated`). Specs are never pushed back: the stored copy can be a bundle
of many files.

**Bundling resolves only what is in the snapshot.** `adapters/repo-specs.ts`
inlines the first reference to a sibling file and turns later references, and
cycles back into it, into internal `$ref`s to where it was placed. That keeps
shared schemas shared and cross-file recursion finite. Remote, missing and
repo-escaping refs are left as written and reported as run warnings; the
parser then refuses a remote ref at finalize, the same answer an upload gets.
The version is the hash of the bundle, so editing a referenced sibling changes
the spec. `apiSpecs` is a comma- or newline-separated string (connector config
values are strings), read by one helper, `apiSpecGlobs`. A file under a glob
that declares no `openapi`, `swagger` or `asyncapi` key, such as a schema
fragment, is skipped quietly.

**Spec pages are not judged by a model.** A spec page is the repository's
file: a model-written body would bypass the sync and its breaking-change MR,
and the next sync would overwrite it. The spec's finding (`AgentFinding.apiDrift`)
is the deterministic comparison and carries no draft. Prose pages tied to the
same pull request get the mismatch list in their judgement prompt, wrapped
untrusted.

**A pull request reports only what it introduces.** The check overlays the
changed files read at the head (the `headImports` rule from
[51](51-component-pages.md)) and diffs the mismatch sets base → head.
Pre-existing drift in a PR comment would blame the reviewer for a state they
did not create. The on-demand check reports everything. A pull request that
touches neither a spec nor a file declaring a route returns `null`, so the
spec is not tied. Route extraction reads the whole archive, not `subdir`,
because a docs connector's spec describes code outside `docs/`.

**Extraction is partial on purpose.** `route-extract.ts` reads NestJS
(`@Controller`, `@Get`…, `@Sse`, `setGlobalPrefix`; `@ApiExcludeController`
and `@ApiExcludeEndpoint` honoured), Express, Fastify, Hono and Koa (only in a
file that imports one, which keeps `axios.get('/users')` out), FastAPI
(`APIRouter(prefix=)`, `include_in_schema=False` skipped), and Go `net/http`,
gorilla, chi, gin, echo and fiber. Tests, fixtures, examples and vendored code
are not read. A non-literal path is counted as `dynamic`, never guessed.

## Test suites (#468)

Every HTTP operation card has a quick-action menu (the flask beside the lock)
whose first item is **Generate test requests**. It writes a QA suite for the
operation: positive and negative cases, each with a name, the rule it covers,
the request and the expected status and body, exported as a **bash script**
(curl + jq) or a **Postman Collection v2.1** (one request per case, the status
as a `pm.test`). Both exports carry the bound fixtures' setup and teardown (see
below), which is why they come from `?format=` on the API rather than from the
browser.

**Coverage is the spec's, not the model's.** `testCasesFor` in
`@knowledge/contracts/api/test-cases` lists the cases an operation requires —
a positive case per documented 2xx; a negative case per required query or
header parameter, per required body field and for the whole body when it is
required; per type violation; per enum value outside the set; both sides of
every `minimum`/`maximum` (and their exclusive forms), `minLength`/`maxLength`
and `pattern`; missing credentials when the operation is secured; and one per
documented 4xx/5xx. A query or header value is text on the wire, so only a
non-string type is "wrong" there. Path parameters get no missing case (that is
another route), cookie parameters none at all (samples never send them), body
fields are walked three levels deep through objects (not into arrays), and a
form body's fields are not walked.

The `tester` agent ([20](20-agents.md)) only fills: a realistic baseline
request and, per case id, a name, a sentence and what to check. A baseline
value that breaks the schema (`conformsToSchema`, the same rules the catalogue
covers) is dropped for the spec's own example. `buildTestSuite` then builds
every listed case from the baseline by the same `SampleRequest` model the code
samples print, so a sample and a case cannot disagree, and names any case the
model skipped. A `pattern:match` case needs a value that matches; when neither
the spec's example nor the model supplies one the run fails rather than store
a suite with a case that does not test what it says.

**Cached, keyed by what the suite is built from.** `api_test_suites` is unique
on spec document, entity key, `operationHash` (SHA-256 of
`operationFingerprint`: the operation, its path-level parameters, every `$ref`
it reaches, servers and security), `TEST_CASE_CATALOGUE_VERSION` and
`agentHash` (`testerConfigHash`: instructions, skill ids, provider and model).
A revision that does not touch the operation keeps the suite; one that does,
or an admin override of the tester, misses, and the next Generate asks the
model. Generate on a hit makes no model call and writes no `ai_usage` row.
**Regenerate** overwrites the row under its key. The card shows when the suite
was generated and from which revision.

**Who may generate.** Reading and exporting a cached suite needs viewer on the
spec. Generating needs viewer **and** the member capability
`api-test-suites.generate` ([06](../architecture/06-auth-acl.md#member-capabilities)),
checked by the route's guard and again by the run when it executes — revoking
it after the click fails the run before any model call. A second Generate
while a run for the same key is waiting joins it: the lookup and insert run
under one advisory lock per key. The model call is billed to the person as
`test-suite`.

## Test fixtures (#483)

A fixture is a document of kind `test-fixture`: the calls a test needs before it
can run (log in, create the invoice, carry its `id` forward), manual notes for
state no API creates, and teardown calls that always run. Its body is YAML or
JSON:

```yaml
fixture: 1
inputs: { currency: EUR }        # non-secret run values; null = ask at run time
steps:
  - id: login
    call: op:auth:POST /sessions  # any spec in the workspace; {param} folds
    request: { body: { password: '{{secret.qaPassword}}' } }
    expect: 201
    capture: { TOKEN: $.accessToken }        # $.a.b, $.items[0].id, $['k'], header:Name
  - id: merchant
    manual: A merchant with KYC approved exists.
teardown:
  - call: op:billing:DELETE /invoices/{id}
    request: { path: { id: '{{invoiceId}}' } }
```

**Validated at finalize, as the author.** The shape (`readTestFixture`: unique
ids, call keys, capture rules, every `{{var}}` captured by an earlier step) and
then the workspace: every call must resolve to an operation at a spec head the
revision's author can open, and an Authorization, Proxy-Authorization or Cookie
header, or the operation's API-key header or query parameter, may hold only
placeholders. `{{input.x}}` counts as a literal there, since an input may carry
a default in the fixture. A refusal is a **400** naming the step, with every
issue in `details.issues`.

**Graphed and flagged.** Each call is a revision-scoped `DEPENDS_ON` edge to the
`op:` entity, so impact analysis lists the fixtures calling an operation. When a
spec change removes a called operation, the fixture shows up under **Broken
fixtures** in knowledge health, and its read view lists the issue. Both are
derived on read from `api_fixture_calls` against today's spec heads.

### Binding fixtures to a suite (#483, phase 2)

A suite **binds** fixtures in `api_test_bindings`, keyed by spec document +
operation entity key (+ case id), so a binding survives Regenerate and spec
edits. A suite-level fixture runs once before the cases; a per-case one runs
just before its case, its captures shadow the suite's for that case only, and
its teardown runs right after. Binding is a person's act — Bind in the suite
panel or `knowledge_set_test_fixtures` — and needs `api-test-suites.generate`.
Every fixture must be a `test-fixture` the caller can open in the spec's
workspace; a binding to one the reader cannot open is listed without its title.

**Candidates come from the spec.** `suitePrerequisites` (contracts) finds the
operations of the same spec that produce a value this one needs: a response
`links` entry targeting it (by `operationId` or `operationRef`) first, then a
path parameter matched to a non-GET operation's 2xx response field of the same
name (a generic `id` only under its own collection: `POST /invoices` for
`/invoices/{id}`). The candidates are the fixtures whose head calls one of
those producers, in that order. **Ask tester** queues a `tester` run that
reorders and explains them; its answer stays on the run (`details.fixtureRanking`)
with the hash of the candidate set it ranked, and the candidates route applies
it only while that set is unchanged. Nothing is bound by the model.

**The cache key gains the bindings.** `api_test_suites.fixtures_hash` is the
bound fixtures' ids and head content hashes ('' for none), so binding,
unbinding or editing a bound fixture is a miss: the suite 404s until the next
Generate, and only suites bound to that fixture miss. `TEST_CASE_CATALOGUE_VERSION`
is 2. The tester is told what setup captures and may write `{{invoiceId}}`
where a value must already exist; a placeholder naming anything not captured
is dropped like any value that does not fit the schema.

**One chain, two printers.** `testChain` (`@knowledge/contracts/api/test-chain`)
orders setup → cases (negative before positive) → teardown, and both exports
print it. The bash script refuses to start until every secret is exported,
stops at the first failed setup step, runs every case, and tears down from a
`trap` — skipping a teardown step whose setup never captured what it sends. A
case with its own fixtures runs in a subshell. The Postman collection has Setup
and Teardown folders, sets a collection variable per capture, jumps to
teardown on a failed setup step, and restores shadowed variables after a case.
Inputs carry their defaults; secrets and credential slots no fixture captures
are variables with no value. A capture named like a credential slot (`TOKEN`)
fills it.

### Running a suite (#483, phase 3)

**Run suite** in the suite panel runs the whole chain from the browser against
a real server, for a member holding `api-test-suites.run`
([06](../architecture/06-auth-acl.md#member-capabilities)) — independent of
role, implicit for admins, like `generate`. Without it, Run is disabled and the
panel says which permission is missing.

**One plan, any client.** `GET /v1/api-specs/:id/test-run-plan` (viewer +
`api-test-suites.run`) is the cached suite as `testRunPlan` prints it: setup →
cases (negative first, each with its own setup and teardown) → teardown, every
request flattened to strings with `{{placeholders}}` (captures, `input.x`,
`secret.x`, credential slots), and each call's **target** — the spec document
and head revision defining its operation, and the server its URL starts with.
The plan holds no value. `runTestPlan` (contracts) walks it with an injected
`send`: a failed setup step makes every case `not-run`; a case runs between its
own setup and teardown with its captures shadowed; teardown always runs, after
a failure or Stop, and skips a step whose placeholders were never captured.
`fillRunRequest` encodes a value in the URL, escapes it inside a JSON body,
and leaves out a header whose slot is empty (an empty credential is "no
credentials", as in the try console). The browser runner and an agent
(`knowledge_get_test_run_plan`) walk the same plan, so they get the same results.

**Two routes out, as in the try console.** From the browser (CORS permitting),
or through the proxy's twin `POST /v1/api-specs/:id/test-run/send` — the same
`ApiTryService.send` (mode, source policies, `safeFetch`, target check, caps,
audit as `api.try`), behind `@Access('viewer', 'document', { capability:
'api-test-suites.run' })` instead of editor, since `@Access` cannot express
role-or-capability. `:id` is the spec defining the step's operation, so a login
step in another spec is checked against that spec. It shares try-it's per-user
rate limit; a 429 holds the row for `retryAfter` and sends again, so a long
suite finishes. Revoking the capability mid-run fails the next proxied step.

**Values never leave the run.** The form asks for the values in the plan.
Secrets and credential slots start blank. Inputs start at the fixture's default.
The runner never reads Try-it credentials. Values live in the run form and
are sent only in the requests using them. Its server selector applies to the
suite's own spec. Steps in other specs keep their planned servers. Results
— expected vs actual status, outcome, duration, captures with secret-like names masked
(`isSecretName`) — are never stored.

### The QA view (#483, phase 4)

`/qa` in the app shell answers "which operations are ready to test" across the
active project's OpenAPI specs. `GET /v1/qa/overview` (`@Access('viewer',
'query', { guests: true })`, scope-filtered; `knowledge_qa_overview` is its
twin) lists every HTTP operation at each spec head with a state derived on read
by `qaSuiteStatusFor` (contracts), worst first:

| state | means |
| --- | --- |
| `review` | a bound fixture is archived, or its head calls an operation no spec head defines (`brokenCallsSql`, the knowledge-health predicate) |
| `none` | no suite row for the operation |
| `outdated` | suite rows exist, none under today's cache key |
| `unbound` | a current suite, prerequisites the spec names (`suitePrerequisites`), no suite-level binding |
| `ready` | a current suite with its setup bound, or none needed |

"Current" is the panel's own key — operation hash, catalogue version, tester
hash, bound-fixture hash — so `/qa` and the suite panel never disagree. Nothing
is stored: one spec read per spec (operation hash and prerequisites), then the
suite, binding and fixture-call rows. A bound fixture the reader cannot open
still counts toward `review`, without a title. Each row also counts the
fixtures the reader may open that call the operation (`countCalling`, the
library's own predicates), linking to the **Fixtures** tab narrowed to it. The
library follows the active project unless narrowed to one operation or spec,
where it crosses projects, as the counts do.

### The server runner (#483, phase 5)

**Run on server** runs the same plan from the worker, against a **test
environment**: a name, one server URL, non-secret inputs, and secrets in one
`ai/secret-box.ts` envelope (`api_test_environments`). Editors manage them on
the **Environments** tab of `/qa`; secrets are write-only — the API returns
their names, a PATCH sets, replaces (`"name": "value"`) or removes
(`"name": null`) one, and nothing reads a value back except the worker.

**Off unless both say on.** `API_TEST_RUNNER_MODE` (default `off`) is a ceiling
and `workspace_settings.api_test_runner` the workspace's opt-in, shown on
Settings → API as asked / ceiling / applied (`resolveApiTestRunner`). With it
off, the Server route is absent, `POST …/test-runs` and
`knowledge_run_test_suite` refuse 403 `runner-off`, and the worker refuses a
run it already queued.

**One egress path.** `ApiTryService` moved, with `ApiSettingsService`, into the
controller-free `ApiRunnerCoreModule`, which the worker loads. A step goes out
through `sendAs(owner, …, metered: false)`: the workspace's proxy mode, source
policies, `safeFetch`, the target check (only servers the step's spec declares)
and the `api.try` audit under the run's owner — exactly what the proxy
reaches. The environment's server replaces a step's server only when that
step's spec declares it in `servers`; otherwise the spec's own server is used.
Unmetered because a run is bounded by its plan.

**A secret goes only where its environment says.** `runTestPlan` takes the
environment's secrets as guarded values: they are filled into a request only
when its final URL is on the environment's own server origin or on one listed
in `secret_origins` (a login service on another host). A step that needs a
secret and goes anywhere else is not sent and reads `withheld:<names>`; inputs
and captures are not restricted. Declaring a server in a spec therefore decides
where a step may go, never where a stored secret may go. A PATCH that adds a
destination (a new server origin, a new listed origin) keeps only the secrets
that request sets itself, so pointing an environment somewhere new takes
knowing its secrets.

**The worker generates, the API stores the ask.** `POST
/v1/api-specs/:id/test-runs` resolves the plan under the person's scope and
inserts a `queued` `api_test_runs` row holding it (placeholders, never a value);
the job carries the run id only, so no secret sits in Redis. The worker claims
it (`queued → running`, one guarded update), checks again at execution — runner
on, owner still holds `api-test-suites.run`, may still open every spec the plan
calls, environment still exists — walks it with `runTestPlan`, and writes the
results without any capture named like a secret (`isSecretName`). Then it keeps
the newest `API_TEST_RUNS_KEPT` (20) runs of the suite. One attempt: a run that
died mid-suite already sent requests, and replaying setup is not a retry.

The run panel shows the result in the browser runner's table, from the plan
stored on the run, and lists the suite's recent runs; `/qa` gains a last-run
column while the runner applies. Scheduling is out of scope.

## Surface

| What | Where |
| --- | --- |
| Tables | `documents.kind`, `documents.spec_slug`, `api_operations`, `workspace_settings`, `merge_requests.breaking_ack_*`, `api_test_suites`, `api_fixture_calls`, `api_test_bindings` |
| Runs (#483) | `@knowledge/contracts/api/test-chain` (`testRunPlan`, `runTestPlan`, `fillRunRequest`, `isSecretName`); `ApiFixturesService.plan`; web `ApiTestRun` |
| Fixtures (#483) | `@knowledge/contracts/api/fixtures` (`readTestFixture`, `parseCaptureRule`, `evaluateCapture`, `resolvePlaceholders`, `literalCredentialIssues`); `ApiFixturesService` in `ApiSpecsCoreModule`; `TestFixturesController` (`GET /v1/test-fixtures`, `GET /v1/test-fixtures/:id`, viewer); web `TestFixtureEditorPage` (`/create/fixture`, `/documents/:id/fixture`) and `TestFixtureView` |
| Vocabulary | `@knowledge/contracts/api` (`API_DOCUMENT_KINDS`, keys, `API_TRY_PROXY_MODES`, `API_BREAKING_CHANGE_POLICIES`, `API_DRIFT_KINDS`), `…/api/diff` (`API_CHANGE_RULES`), `…/api/samples` (`CODE_SAMPLE_LANGS`, generator), `…/api/test-cases` (`testCasesFor`, `buildTestSuite`, `testSuiteCurl`, `testSuitePostman`, `operationFingerprint`) |
| Parse, project, read, diff | `api-spec.parser.ts` (`parseApiSpec`), `api-spec.projection.ts` (`renderSpecProjection`, `renderOperation`), `api-diff.ts` (`diffApiSpecs`), pure; `ApiSpecsService` (`project`), `ApiSpecReadService`, `ApiSpecDiffService` in `ApiSpecsCoreModule` (both processes) |
| Controllers, try-it, settings, drift check, test suites | `ApiSpecsController`, `ApiOperationsController`, `ApiSettingsController`, `ApiTryService`, `ApiSettingsService`, `ApiDriftCheckService`, `ApiTestSuiteRequestsService`, in `ApiSpecsModule` (API-only); `ApiTestSuitesService` (the store) in `ApiSpecsCoreModule`; the `tester` run in `agents/runners/tester.ts` (`writeTestSuite`) |
| Ingestion | `IngestionProcessor` step 2 (spec branch) and 7a (`GraphService.replaceRevisionSpecFacts`) |
| Gate | `MergeRequestsService` (`breakingBlocks`, `assertBreakingAcknowledged`, `setBreakingAck`) |
| Sync | `adapters/repo-specs.ts`, `apiSpecGlobs`, conflict reason `spec-changed` |
| Drift | `connectors/adapters/route-extract.ts`, `agents/api-drift.ts`, `code-research/api-drift.service.ts` |

| Route | Access |
| --- | --- |
| `POST /v1/documents` with `kind` | editor; validates the spec first |
| `GET /v1/api-specs?workspaceId=&projectId=` | viewer, query, guests |
| `GET /v1/api-specs/:id?revisionId=` | viewer, document |
| `GET /v1/api-specs/:id/operations?revisionId=` | viewer, document |
| `GET /v1/api-specs/:id/samples?entityKey=&method=&lang=` | viewer, document |
| `GET /v1/api-specs/:id/diff?from=&to=` | viewer, document |
| `POST /v1/api-specs/:id/try` | editor, document; 403 when the mode is `off` |
| `POST /v1/api-specs/:id/drift-check` | editor, document; `202 { runId, existing }` |
| `GET /v1/api-specs/:id/test-suite?entityKey=&format=` | viewer, document; the cached suite or 404; `format=curl\|postman` answers with a file |
| `POST /v1/api-specs/:id/test-suite` `{ entityKey, regenerate? }` | viewer, document, capability `api-test-suites.generate`; `{ suite }` from the cache or `{ runId, existing }` |
| `GET /v1/api-specs/:id/test-run-plan?entityKey=` | viewer, document, capability `api-test-suites.run`; the run plan, no values |
| `POST /v1/api-specs/:id/test-run/send` | viewer, document, capability `api-test-suites.run`; one proxied step, `/try`'s body and answer |
| `GET /v1/qa/overview?workspaceId=&projectId=&documentId=` | viewer, workspace (guests too), filtered by scope; every HTTP operation's suite state |
| `POST /v1/api-specs/:id/test-runs` | viewer, document, capability `api-test-suites.run`, runner on; queues a server run (202) |
| `GET /v1/api-specs/:id/test-runs?entityKey=` / `…/test-runs/:runId` | viewer, document; a suite's recent runs / one run's plan and results |
| `GET\|POST /v1/workspaces/:id/test-environments`, `PATCH\|DELETE …/:environmentId` | viewer to read (names, server, inputs, secret names, secret origins); editor to write; secrets write-only, and cleared by a change that adds a place they may go |
| `GET /v1/api-operations?workspaceId=&q=&documentId=&entityKey=` | viewer, query, guests; operations at each spec's default-branch head |
| `GET` / `PATCH /v1/workspaces/:id/api-settings` | viewer / admin, workspace |
| `GET /v1/documents/:id/compare` | unchanged; gains `api` on a spec |
| `GET /v1/merge-requests/:id/api-changes` | viewer, merge request |
| `POST` / `DELETE /v1/merge-requests/:id/breaking-ack` | admin, merge request |

The samples and test-suite routes take `entityKey` as a query parameter (or body field), not a path segment,
because a key holds `/` and `:`. A page passed to a per-document route is a 400
`error.apiSpec.notSpec`.

| MCP tool | Guard |
| --- | --- |
| `knowledge_list_api_operations` | viewer; read tool |
| `knowledge_get_api_operation` (`lang` for samples) | viewer; read tool; returns the projection section and the linked pages |
| `knowledge_diff_api_spec` | viewer; read tool |
| `knowledge_create_revision` | unchanged guard; on a spec or fixture it takes `syntax: yaml \| json` and grafts no frontmatter |
| `knowledge_create_document` | unchanged guard; takes `kind` and `syntax`, so an agent can create a spec or a fixture |
| `knowledge_list_test_fixtures` (`entityKey?`, `documentId?`) | viewer; read tool; filtered by scope |
| `knowledge_get_test_fixture` | viewer, document; read tool; steps, resolved operations, run values, issues now |
| `knowledge_get_test_suite` (`format?: curl \| postman`) | viewer, document; read tool; the suite, or an export with setup and teardown |
| `knowledge_generate_test_suite` (`regenerate?`) | viewer, document + `api-test-suites.generate`; write tool |
| `knowledge_suggest_test_fixtures` | viewer, document; read tool; prerequisites, candidates and current bindings |
| `knowledge_set_test_fixtures` (`bindings`) | viewer, document + `api-test-suites.generate`; write tool |
| `knowledge_get_test_run_plan` | viewer, document + `api-test-suites.run`; read tool; the plan an agent executes with its own HTTP client |
| `knowledge_qa_overview` (`projectId?`, `documentId?`) | viewer, workspace; read tool; filtered by scope; every operation's suite state, worst first |
| `knowledge_run_test_suite` (`environment` by name) | viewer, document + `api-test-suites.run`, runner on; write tool |
| `knowledge_get_test_run` (`runId?` or `entityKey`) | viewer, document; read tool; one run, or a suite's recent runs |

Only `knowledge_generate_test_suite` and `knowledge_set_test_fixtures` are in
`WRITE_TOOLS`, and there is no try-it tool: an agent runs a plan with its own
client, so no request an agent writes is sent through us.

Web: `entities/api-operation/components/` (`ApiReferenceView`, `ApiOperationIndex`,
`OpenApiOperationList`, `ApiOperationDetail`, `ApiOperationLinks`, `ApiRequestPanel`,
`ApiSchemaTree`, `ApiCodeSamples`, `ApiTryConsole`, `ApiChangesPanel`,
`ApiDriftCheck`, `ApiTestSuite` with `use-test-suite.ts`, `ApiSuiteSetup` with `use-suite-fixtures.ts` and the runner `ApiTestRun`, `ApiOperationPicker`, `ApiOperationEmbed`, and the shared
`ApiTabs`, `ApiCode`, `ApiTone`, `ApiMediaContent`), `modules/api-reference/pages/ApiSpecEditorPage.vue`
(`/create/spec`, `/documents/:id/spec`), `modules/api-reference/pages/ApiSettingsPage.vue`
(`/settings/api`), `modules/api-reference/pages/QaPage.vue` (`/qa`), and the **API changes** tab on `MergeRequestDetailPage`,
shown only when the merge request is on a spec. In the graph view, `op:` and
`channel:` entities are squares that open their operation or channel in the spec.

## Operations

- The breaking-change gate can be set per project since #922
  (`projects.api_breaking_change_policy`, [76](76-project-settings.md)): the gate
  reads the policy of the merge request's project, then the workspace's, then
  `warn`. Admin-only at both levels.

- Migrations `20261103100000_api_reference_kind` (`documents.kind`,
  `documents.spec_slug`, `api_operations`), `20261104100000_workspace_settings`
  and `20261105100000_api_breaking_changes` are additive. The previous image
  never reads them, so a rollback is safe. Nothing is backfilled: every
  existing document is a `page`, and an empty policy is `warn`.
- New env vars, all with defaults: `API_SPEC_MAX_BYTES` (5000000),
  `API_SPEC_MAX_OPERATIONS` (2000), `API_TRY_PROXY_MODE` (`off`, a ceiling),
  `API_TRY_ALLOW_PRIVATE_URLS` (`false`), `API_TRY_TIMEOUT_MS` (15000),
  `API_TRY_MAX_RESPONSE_BYTES` (1000000), `API_TRY_RATE_PER_MINUTE` (30). With
  the defaults the proxy refuses every request.
- Migration `20261204100000_api_test_suites` (#468) adds
  `workspace_members.capabilities` (JSONB, default `[]`, not backfilled) and
  `api_test_suites`. Additive; the previous image reads neither.
- Migration `20261205100000_api_fixture_calls` (#483) adds `api_fixture_calls`.
  Additive; the previous image never reads it.
- Migration `20261206100000_api_test_bindings` (#483) adds `api_test_bindings`
  and `api_test_suites.fixtures_hash` (default `''`), and swaps the suite's
  unique index for one that includes it. v0.32.0 reads neither table, so a
  rollback is safe.

## Deliberate deferrals

- GraphQL SDL and gRPC; mock servers, SDK generation and a visual spec
  designer. Specs are edited as text, in a `<textarea>`, not a code editor.
- A system thread on the merge request for each breaking change to a linked
  operation. Posting it needs a trigger when the source branch's revision is
  finalized; a GET must not post.
- The import wizard (`/upload`) does not route `.yaml` / `.json` to a spec.
  The spec editor's **Load file** covers single uploads, and an upload must be
  one bundled file.
- An automatic `EntityAlias` when a title changes. The pinned slug makes it
  unnecessary.
- Try-it, drift and test suites for AsyncAPI: a channel has no HTTP request to
  send, no route to compare and nothing to test.
- For test suites (#468): a mock server, asserting response bodies beyond the
  status, a suite for a whole spec at once, and other export formats (Insomnia,
  HTTPie, k6). Running the cases ships with #483 phase 3; a server-side runner
  is phase 5. Suites under a key no head reaches any more are
  never purged; a document's deletion cascades them.
- An `operationKey` picker on the workflow canvas; items get keys from the
  fan-out step only.
- The static markdown renderer (published sites, previews) draws API blocks as
  plain tables and does not show a linked block's live operation. In read
  mode, a comment anchored inside a hand-written API table has nothing to draw
  on, because the table is redrawn as rows.
- A webhook push that only touches a referenced spec sibling waits for the
  next sync: a delivery names files, not bundles.
- Spec files above 1 MB never reach the archive (`MAX_FILE_BYTES` in
  `repo-archive.ts`), so they cannot sync, although `API_SPEC_MAX_BYTES` is
  5 MB.

## Verification

### Interactive reader (#1863, #2000)

Run against the local API, ingestion worker, web app and storage with Chrome
installed. Use `AUTH_MODE=none` on a development stack. From the repository root,
list the cases and run both languages together.

```sh
bun run --filter @knowledge/web test:e2e openapi-reader.spec.ts --list
bun run --filter @knowledge/web test:e2e openapi-reader.spec.ts
```

`apps/web/e2e/fixtures/openapi-orders.ts` creates the documents through the API
without using file import. The saved link
`/documents/<documentId>?op=op%3Aorders%3Aget-%2Forders%2F%7B%7D` opens
`GET /orders/{id}`. Its path example is `ord-42`. Expand `lines` beside the
200 JSON example to see `quantity`, then choose 404 to see **No example provided**.
The `without-get` branch retains PATCH on the same path.

On 2026-12-22, Playwright listed and passed 36 cases in Chrome, 18 in English
and 18 in Russian, with stub embeddings and optional full-text indexing off.
The run covered desktop keyboard navigation and a 390 px touch viewport.
Both languages produced the same counts.

- The 303-operation head mounts one `[data-op]` detail. Opening GET, switching
  to PATCH and viewing PATCH on the 302-operation revision make three linked-page
  reads, one per selection. A late GET result never replaces the PATCH links.
- Navigation sends zero Try requests. The explicit-send case intercepts three
  browser attempts and two proxy attempts, including delayed results. Switching
  operations clears credentials and responses. All four copied samples use
  placeholders for credentials.
- The REST table at `/settings/docs/api-reference` retains its public, viewer
  and editor labels when filtering by tag and method. The AsyncAPI fixture
  keeps both channel cards, their messages and the channel index.

### Other checks

- Specs: `api-spec-parse.spec.ts` (3.0, 3.1, Swagger 2, AsyncAPI 2.6 and 3.0,
  remote `$ref` refused without a fetch, limits, key folding, projection,
  slug pinning, the 422 shape), `api-samples.spec.ts` (golden output per
  language, `x-codeSamples`, credentials never in a sample),
  `api-try-proxy.spec.ts` (mode off, targets outside `servers[]`, private and
  rebinding hosts, redirects, caps, dropped headers, audit, rate limit,
  read-only key), `workflow-operations.spec.ts`, `api-diff.spec.ts` (every
  catalogue rule emitted, reorder and rename are no change, recursion),
  `api-spec-sync.spec.ts` (bundler, globs, staging to an MR in every mode,
  supersede), `api-drift.spec.ts`, and the extended `pr-drift.spec.ts` and
  `relations.spec.ts`. `api-breaking-gate.e2e-spec.ts` needs live infra and is
  not in CI; it passed locally (warn vs block, the 409, ack, a stale ack after
  a push).
- Live on dev, phase by phase: an OpenAPI 3.0 spec indexed with its
  `DESCRIBES` edges and was found by an operation summary; the reader and
  try-it were driven in Chrome in ru and en, dark and light, and a 390 px
  frame, with sends to httpbin from the browser and through the proxy;
  `swagger-api/swagger-petstore` synced as a spec, and switching its branch
  opened an MR reporting 6 breaking and 32 non-breaking changes; this
  repository's routes against `apps/api/openapi.json` matched (405 routes, no
  disagreements) through **Check against the code**.
- Not checked live: a real pull request or webhook through the drift path, the
  web mismatch list with actual rows, the connector review pane's text view
  and the setup dialog's spec suggestions.

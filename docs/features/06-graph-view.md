# 06 — Document graph view

> Оригинал: «Просмотр графа документа (зависимости и связанные сущности)»

## What it is

A **Graph** tab on the document page visualizing the document's neighbourhood
in the knowledge graph: its entities, and other documents connected through
them.

## Design

- **API**: `GET /v1/documents/:id/graph?depth=<1..3>` →
  `DocumentGraphResponse { nodes, edges }` where nodes are
  `{ id, kind: 'document' | 'entity', label, category? }` and edges carry
  `{ from, to, type, confidence, extractor }`. Implemented in
  `DocumentsService.getDocumentGraph` over
  `GraphService.getWorkspaceRelationGraph` + the pure BFS helpers in
  `graph-walk.ts` (`depth` = entity hops; one entity hop = two BFS hops, same
  convention as Phase 4 traversal). The workspace predicate is enforced by
  `GraphService` as always.
- **Web**: `GraphView.vue` and `GraphCanvas.vue` host `KnowledgeGraph.vue` for
  the compact rail and full workspace graph. The framework-free
  `graph-renderer.ts` owns the D3 force simulation, Canvas2D drawing, camera,
  labels and hit testing shared by both rendering paths. Documents open a
  preview sheet; modified and middle clicks retain browser-style new-tab
  navigation. Real off-screen links remain the keyboard and screen-reader
  route to every page.

## Document islands on the index (#1867)

The Documents view on `/documents` starts with direct links. Saved choices
take precedence. The Entities view and per-page neighbourhoods still use
the force layout. The workspace response separates `pageLinks` from entity
facts in `edges`. Only links from a current default-branch head qualify.
The API limits both ends to the same listed, unarchived, visible pages in
scope and collapses anchors by direction before counting. Historical reads
and comparisons omit current links.

The API spends its 4,000-edge budget on direct links first, then facts.
API degree counts returned incident edges. The Documents view counts one
line per visible pair, including reciprocal links and shared entities.
It skips entities with more than 12 visible pages, keeps the tags on each
source, and limits the expanded projection to 4,000 lines. Either limit
on edges triggers a partial-graph notice. A page without a line may still
have links missing from these results.

Both renderers pack weakly connected components and singletons in rows
before fitting the camera. Arrowheads show link direction. A dashed line
alone means the pages share an entity. Hover or tap a line, or select a
page in Connections for the same details. Escape or tapping away dismisses
the details without moving the camera.

## Dense rendering and the activation rule

At mount, **500 or more projected nodes** select one dedicated module worker
when `Worker` and `HTMLCanvasElement.transferControlToOffscreen()` are
available. Smaller graphs and unsupported browsers keep direct Canvas2D. The
choice is made before the visible canvas's first `getContext()` and is stable
across filters for that mount; a new graph mount chooses again.

The worker owns physics, drawing, camera transforms and hit testing together.
Node positions never cross the thread boundary. Graph data is sent only when
its projection changes, pointer moves are coalesced to one per animation
frame, and replies contain only focus, tooltip and action data. Vue retains
pointer capture, keyboard links, sheets, navigation, theme observation and
size measurement. Generation and revision ids reject stale replies. A worker
failure after transfer replaces the canvas before falling back to the main
renderer. No worker starts during SSR or for a small graph.

The 500-node floor is a tradeoff, not a claim that a worker is always faster.
Integrated Chrome runs used the Vite development server, the real `/documents`
route, lazy graph chunk and controls, mocking only `GET /v1/documents/graph`. Each sample used a fresh
cache-disabled context; first draw is navigation to the first rendered graph
frame, and input is Chrome Event Timing duration for short pointer drags while
opening and settling. Three runs contributed median first draw and pooled p95
input. Fixtures use the same branching synthetic topology as the isolated
benchmark.

| Fixture | Chrome | Before: main renderer | After: selected path | Drag input p95 |
| --- | --- | ---: | ---: | ---: |
| 300 nodes / 893 edges | unthrottled | 0.86 s | 0.88 s, main | 48 → 32 ms |
| 300 nodes / 893 edges | 4× CPU | 1.87 s | 1.90 s, main | 32 → 32 ms |
| 1,000 nodes / 2,993 edges | unthrottled | 1.14 s | 1.96 s, worker | 48 → 24 ms |
| 1,000 nodes / 2,993 edges | 4× CPU | 3.41 s | 2.56 s, worker | 72 → 32 ms |

Mid-size runs justify the floor: at 500 nodes / 1,493 edges under 4× CPU,
worker first draw was 2.02 s versus 2.67 s forced-main, with 24 ms versus
40 ms input p95. At 750 nodes / 2,243 edges the figures were 2.29 s versus
3.44 s and 32 ms versus 48 ms. At 300 nodes the isolated and integrated runs
showed no worker benefit worth its transfer cost. Unthrottled dense opening
pays worker/chunk startup (the 1,000-node regression above), while opening and
settling input stays responsive; small graphs preserve the old low-latency
path. These are desktop synthetic fixtures, not a physical lower-end device
validation.

## Future work

- Neighbourhood expansion on click.

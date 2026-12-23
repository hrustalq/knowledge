# Architecture documentation

How the platform is **actually built**, one document per logic layer.

These sit between the two documents that already existed and kept getting
conflated:

- **[`plan.md`](../../plan.md)** is design intent — the architecture as decided,
  the API surface as designed, the phased execution plan. It stays authoritative
  for _what we set out to build_.
- **[`docs/features/`](../README.md)** is the product layer — one document per
  user-visible feature, 01–27.
- **This directory** is the implementation record for cross-cutting machinery that
  belongs to no single feature: the revision DAG, the guards, the error envelope,
  the event bus, the SSR shell.

Where the code has diverged from `plan.md`, these documents say so explicitly.
`plan.md` is not retro-edited to match the code; a divergence is a fact about the
system, and hiding it makes the design document quietly untrustworthy.

Code-level conventions and gotchas live in [`conventions.md`](conventions.md), not
here; [`../../CLAUDE.md`](../../CLAUDE.md) is the agent operating manual and carries
the always-on subset, linking here for the rest. If a rule fits on one line and
applies everywhere, the manual states it and this directory holds the full version.

| #   | Layer                                                        | Covers                                                                                 |
| --- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| 01  | [Entrypoints & module boundaries](01-entrypoints-modules.md) | The five entrypoints, the Core/Queue/API/Worker split, buildless packages              |
| 02  | [Persistence & revisions](02-persistence-revisions.md)       | Branches, the immutable revision DAG, compare and diff caching                         |
| 03  | [Ingestion](03-ingestion.md)                                 | The write path, embeddings providers, deterministic relations, stale sweeps            |
| 04  | [Search & graph](04-search-graph.md)                         | Hybrid search, BM25 fusion, inference, entity traversal                                |
| 05  | [Merge & review](05-merge-review.md)                         | Merge requests, gates, threads, reviewers, saved filters                               |
| 06  | [Auth & ACLs](06-auth-acl.md)                                | `AUTH_MODE`, the two guards, sessions, workspace roles, audited graph query            |
| 07  | [Generated client & error contract](07-api-client-errors.md) | `make api-client`, `ApiErrorPayload`, the typed web client                             |
| 08  | [Events & live updates](08-events-live.md)                   | Redis pub/sub, SSE, the WS gateway, optimistic cache updates                           |
| 09  | [Web frontend](09-web-frontend.md)                           | The SSR shell, per-request isolation, cookies, hydration hazards                       |
| 10  | [Caching](10-caching.md)                                     | Query cache, `Cache-Control` and 304s, the Redis read cache, the service worker        |
| 11  | [Web layers & modules](11-web-modules.md)                    | `app → widgets → modules → entities → stores → shared → core`; modules never import each other |
| 12  | [CouchDB storage evaluation](12-couchdb-storage-evaluation.md) | Why PostgreSQL and MinIO stay; replication, offline sync and migration cost                    |
| 13  | [microVM sandbox evaluation](13-sandbox-microvm-evaluation.md) | smolvm vs Firecracker, gVisor, Kata, microsandbox, E2B; why it is deferred and what to harden first |
| 14  | [What "ontology" means](14-ontology-decision.md)             | Entity and relation types vs an ontology; why the word stays out of the product, and the vocabulary |
| 15  | [Infrastructure requirements](15-infrastructure-requirements.md) | Workload inventory, scaffold vs serve, sizing from the manifests, external dependencies, operations |
| 16  | [Assistant and agent diagnostics](16-assistant-diagnostics.md) | Replaying a failed tool and a resumed chat, gaps in traces and usage, proposed outcome record |
| 17  | [Following one agent run](17-agent-run-activity.md) | Finding a run, reading live and saved steps, retry gaps and what viewers may see |
| 18  | [Optional reasoning in chat](18-reasoning-summaries.md) | Provider capabilities, per-reply controls, streamed summaries and what survives a reconnect |
| 19  | [Isolated skill scripts](19-skill-script-contract.md) | Runner contract, execution permissions, limits and threat model |
| 20  | [Disposable gVisor runner](20-skill-script-runner.md) | Authenticated job, image pins, confinement, setup and test evidence |
| 21  | [Operate and recover Agent Skills](21-skill-operations.md) | Workspace review, script permissions, incident response, audit and storage cleanup |

Two reference documents sit beside the layer docs, outside their numbering:

- [`conventions.md`](conventions.md) — every code-level rule and gotcha, the full
  version of what the agent manual summarises.
- [`feature-map.md`](feature-map.md) — one dense row per feature (01–89): the shipped
  mechanism and the files that own it, with `docs/features/NN` as the authority.

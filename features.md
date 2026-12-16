# Features

The feature index: every feature the repository records, grouped by what it
lets a person do. Each row links its design record under
[`docs/features/`](docs/features/); the shipped mechanism and the files that own
it are one row in [`docs/architecture/feature-map.md`](docs/architecture/feature-map.md).

Status is copied from the feature table in [`docs/README.md`](docs/README.md),
never inferred. `—` means that table records no status for the feature.

## Authoring and content

| # | Feature | What it does | Status |
| --- | --- | --- | --- |
| 1 | [Document view](docs/features/01-document-view.md) | Read a page as rendered markdown with its frontmatter and metadata. | ✅ implemented |
| 3 | [Editor](docs/features/03-editor.md) | A Confluence-like rich editor whose blocks round-trip through markdown. | ✅ MVP |
| 5 | [Revision viewer](docs/features/05-revision-viewer.md) | The revision list and a line diff for any two revisions. | ✅ implemented |
| 7 | [Categorization](docs/features/07-categorization.md) | Free-text page categories with a label fallback. | ✅ implemented |
| 8 | [Nesting](docs/features/08-nesting.md) | A page tree with directories, exposed as `GET /v1/documents/tree`. | ✅ implemented |
| 11 | [Projects](docs/features/11-projects.md) | The containment layer between the workspace and its pages. | ✅ implemented |
| 14 | [Glossary](docs/features/14-glossary.md) | Project-scoped terms linked at read time, never rewriting a page. | ✅ implemented |
| 17 | [Workflows](docs/features/17-workflows.md) | A configurable xstate graph of steps run against one page. | ✅ implemented |
| 24 | [Project page](docs/features/24-project-page.md) | The read side of a project: its pages, people and activity. | ✅ implemented |
| 32 | [Tree drag-and-drop](docs/features/32-tree-drag-and-drop.md) | Reparent and reorder pages by drag, keyboard or picker. | ✅ implemented |
| 42 | [Page templates](docs/features/42-page-templates.md) | Reusable page templates with immutable versions and variables. | ✅ #69 |
| 51 | [Component pages](docs/features/51-component-pages.md) | Pages that declare code components and list their usages. | ✅ #236 |
| 52 | [API reference](docs/features/52-api-reference.md) | OpenAPI and AsyncAPI spec documents become browsable references. | ✅ #78 |
| 73 | [Project scaffolding](docs/features/73-project-scaffolding.md) | Create a project from a blueprint — pages, styleguide, templates — in one transaction. | ✅ #716 |
| 85 | [C4 diagrams](docs/features/85-c4-diagrams.md) | Structurizr C4 models with drill-down and in-place editing. | ✅ #1244 |
| 87 | [PlantUML diagrams](docs/features/87-plantuml-diagrams.md) | UML and C4-PlantUML diagrams drawn in the browser, no server. | ✅ #1388 |

## Search and retrieval

| # | Feature | What it does | Status |
| --- | --- | --- | --- |
| 2 | [Search widget](docs/features/02-search-widget.md) | Search with filters applied after hybrid ranking. | ✅ implemented |
| 4 | [Dependent reindex](docs/features/04-dependent-reindex.md) | One level of dependent re-index plus live cache invalidation. | ✅ implemented |
| 6 | [Graph view](docs/features/06-graph-view.md) | A page's local subgraph over the workspace relation graph. | ✅ implemented |
| 25 | [Web research](docs/features/25-web-research.md) | `web_search` and `web_fetch` tools under a source policy. | ✅ implemented |
| 31 | [Code research](docs/features/31-code-research.md) | `code_*` tools over a connected repository. | ✅ implemented |
| 57 | [Temporal graph](docs/features/57-temporal-graph.md) | Read facts as of a date, a revision or a release tag. | ✅ #81 |
| 60 | [Chat search](docs/features/60-chat-search.md) | Search masked chat history under the binding's project audience. | ✅ #339 |
| 63 | [Graph layers](docs/features/63-graph-layers.md) | A community hierarchy and an optional layered search expansion. | ✅ #475 |

## Review, verification and governance

| # | Feature | What it does | Status |
| --- | --- | --- | --- |
| 13 | [Review mode](docs/features/13-review-mode.md) | Annotate a merge request's page the way a PDF is reviewed. | ✅ implemented |
| 27 | [Comment editing](docs/features/27-comment-editing.md) | Edit, delete and resolve comments and threads. | ✅ implemented |
| 28 | [Relation management](docs/features/28-relation-management.md) | An agent proposes page relations as a merge request. | — |
| 35 | [PR drift check](docs/features/35-pr-drift-check.md) | A pull request queues a judgement of the pages it ties. | ✅ implemented |
| 39 | [Page verification](docs/features/39-page-verification.md) | Owners, review intervals, freshness flags and archive. | ✅ #66 |
| 40 | [Knowledge health](docs/features/40-knowledge-health.md) | A dashboard and bulk actions over one staleness predicate. | ✅ #66 |
| 48 | [Page permissions](docs/features/48-page-permissions.md) | Restrictions, groups, guests and access requests. | ✅ #76 |
| 53 | [Doc quality](docs/features/53-doc-quality.md) | Styleguides, MR lint threads, audit scores and a block gate. | ✅ #74 |
| 66 | [Drafts and publishing](docs/features/66-drafts-publishing.md) | Private drafts, working branches and merge-request publishing. | ✅ #474 |
| 71 | [Git remote](docs/features/71-git-remote.md) | A project as a git remote with clone, fetch and push. | 🚧 #636 phase 0 |
| 79 | [Publish mode](docs/features/79-publish-mode.md) | Review or direct publishing, history audience and approvals. | ✅ #958 |

## Collaboration and notifications

| # | Feature | What it does | Status |
| --- | --- | --- | --- |
| 10 | [Activity feed](docs/features/10-activity-feed.md) | What changed in the workspace, and who changed it. | ✅ implemented |
| 15 | [Page comments](docs/features/15-page-comments.md) | Issue-shaped comments on a rail and inline in the page. | ✅ implemented |
| 21 | [Agent mentions](docs/features/21-agent-mentions.md) | An `@mention` brings an agent into a discussion. | ✅ implemented |
| 22 | [Notifications](docs/features/22-notifications.md) | A per-person layer over the broadcast event bus. | ✅ implemented |
| 23 | [Faces and hover cards](docs/features/23-identity.md) | Avatars and hover cards for people and agents. | ✅ implemented |
| 56 | [Co-editing](docs/features/56-realtime-coediting.md) | Real-time shared drafts with presence, carets and branch drafts. | ✅ #80 (flag off) |
| 59 | [Chat harvest](docs/features/59-chat-harvest.md) | Capture decisions from chat threads as reviewed agent memory. | ✅ #82 |
| 61 | [Question flows](docs/features/61-question-flows.md) | Ask one question at a time and rebuild the flow from the answers. | ✅ #425 |

## AI, agents and memory

| # | Feature | What it does | Status |
| --- | --- | --- | --- |
| 9 | [AI assistant](docs/features/09-ai-assistant.md) | Ask, review, suggest and find related pages. | ✅ MVP |
| 12 | [AI settings](docs/features/12-ai-settings.md) | Per-workspace providers, models, skills and budgets. | ✅ implemented |
| 20 | [Agents](docs/features/20-agents.md) | Named, configurable actors behind every AI call. | ✅ implemented |
| 29 | [Deep research](docs/features/29-deep-research.md) | A background research loop over web and internal sources. | — |
| 34 | [Editor assistant](docs/features/34-editor-assistant.md) | A sidebar chat that reads the draft and streams edits into it. | ✅ implemented |
| 38 | [Answer provenance](docs/features/38-answer-provenance.md) | Citations, confidence, votes and a verify stamp on answers. | ✅ #67 phases 1–5 |
| 47 | [Chat bots](docs/features/47-chat-bots.md) | Telegram, Time and Mattermost bots answer as the linked person. | ✅ #71 phases 1–4, #343 |
| 49 | [Agent triggers](docs/features/49-agent-triggers.md) | Events, signed webhooks, mentions and schedules start agent runs. | ✅ #70 |
| 50 | [Agent memory](docs/features/50-agent-memory.md) | Capture tools propose what an agent learned as merge requests. | ✅ #73 |
| 55 | [Learning loop](docs/features/55-learning-loop.md) | Dismissals and outcomes produce proposed agent learnings. | ✅ #305 |
| 67 | [Decision model](docs/features/67-decision-model-evaluation.md) | A GenAPI model pre-filters the arbiter and checks citations. | ✅ #477, #530 |
| 68 | [Memos](docs/features/68-memos.md) | Recordings transcribed, masked and proposed as cited merge requests. | ✅ #551 |
| 75 | [Memo sorting](docs/features/75-memo-sorting.md) | Types, projects and tags suggested before a memo is analysed. | ✅ #879 #880 #878 |
| 80 | [Memory banks](docs/features/80-memory-banks.md) | A memory store agents keep for themselves, per bank, over the memory API and the MCP memory toolset. | ✅ #986, #1763 |
| 81 | [Ticket context](docs/features/81-ticket-context.md) | What the workspace knows about a ticket, as pointers in a budget. | ✅ #1193 |
| 82 | [Methodologies](docs/features/82-methodologies.md) | Blueprints that declare levels, workflows and agents. | ✅ #1121 |
| 86 | [Configurator](docs/features/86-configurator.md) | A goal becomes a reviewable proposal of automation changes. | — |
| 89 | [Call participants](docs/features/89-call-participants.md) | Speaker names resolved per recording from voice profiles. | — |

## Integrations and import

| # | Feature | What it does | Status |
| --- | --- | --- | --- |
| 16 | [Import](docs/features/16-import.md) | A destination, parse and review wizard for uploaded documents. | ✅ implemented |
| 19 | [Connectors](docs/features/19-connectors.md) | External systems as page sources and destinations. | ✅ implemented |
| 26 | [Connector staging](docs/features/26-connector-staging.md) | Staged connector runs with review, step sync and per-page revert. | ✅ implemented |
| 30 | [GitHub repo picker](docs/features/30-github-repo-picker.md) | A GitHub App installation replaces a repo URL and PAT. | ✅ implemented |
| 32 | [Work items and tracker handoff](docs/features/32-connector-work-items.md) | Jira, GitHub and GitLab tickets linked to knowledge objects, status both ways. | ✅ #424 |
| 33 | [Connect AI](docs/features/33-connect-ai.md) | MCP over HTTP, named API keys and a generated skill. | ✅ implemented |
| 36 | [GitHub access](docs/features/36-github-access.md) | Installation grants, OAuth reconnect and disconnect. | ✅ implemented |
| 46 | [Repo wiki](docs/features/46-repo-wiki.md) | A wiki-shaped codebase connector steered by `.knowledge/wiki.yml`. | ✅ #72 |
| 64 | [Embeds](docs/features/64-embeds.md) | Versioned Figma frames embedded in a page and snapshotted. | ✅ #470 |
| 69 | [Connections](docs/features/69-connections.md) | One account's upstream access shared by every compatible connector. | ✅ #564 |
| 72 | [Source-backed pages](docs/features/72-source-backed-pages.md) | A web source syncs into read-only pages whose trust follows the sync. | ✅ #674 |
| 74 | [Plaud import](docs/features/74-plaud-import.md) | Plaud recordings imported as memos from Plaud's own transcript. | ✅ #864 |
| 91 | [Repository scopes and pipelines](docs/features/91-repo-scopes-and-pipelines.md) | GitLab group/subgroup and GitHub org discovery, a reconciling scope that keeps one connector per repository, and a per-binding pipeline of parsers and relation builders. | ✅ #1661 |

## Platform, admin and operations

| # | Feature | What it does | Status |
| --- | --- | --- | --- |
| 18 | [Internationalization](docs/features/18-i18n.md) | English and Russian across the API and both web apps. | ✅ implemented |
| 37 | [AI-readable output](docs/features/37-ai-readable-output.md) | llms.txt and `.md` reads for agents. | ✅ implemented |
| 41 | [Mail](docs/features/41-mail.md) | Verification, reset, invite and notification mail through a queue. | ✅ #132 |
| 43 | [Share links](docs/features/43-share-links.md) | Public read-only links to a page or a subtree. | ✅ #77 phase 1 |
| 44 | [Published sites](docs/features/44-docs-portal.md) | A docs site per project, with snapshots and optional custom domains. | ✅ #77 phases 2a–3 |
| 45 | [Export](docs/features/45-export.md) | Page, subtree or project as ZIP, HTML, PDF or DOCX. | ✅ #77 phase 2c |
| 54 | [Enterprise auth](docs/features/54-enterprise-auth.md) | OIDC, SAML, LDAP, SCIM and enforced SSO. | ✅ #75 |
| 58 | [Usage analytics](docs/features/58-usage-analytics.md) | Reads, searches and MCP calls as events, with dashboards. | ✅ #79 |
| 62 | [QA fixtures and runs](docs/features/62-qa-fixtures-runs.md) | Test fixtures bound to an operation's suite, walked by a runner. | ✅ #483 |
| 65 | [Workspace deletion](docs/features/65-workspace-deletion.md) | A tombstone plus a sweeper that tears down every store. | ✅ #479 |
| 70 | [Feature toggles](docs/features/70-feature-toggles.md) | An admin switches workspace sections off everywhere. | ✅ #604 |
| 76 | [Project settings](docs/features/76-project-settings.md) | A project overrides workspace thresholds, gates and handoff rules. | ✅ #919 |
| 77 | [Workspace purpose](docs/features/77-workspace-purpose.md) | Uses chosen once advise which sections to switch off. | ✅ #934 |
| 78 | [MCP toolsets](docs/features/78-mcp-toolsets.md) | Every MCP tool filed in one toolset; an API key can narrow them. | ✅ #945 |
| 83 | [Admin console](docs/features/83-admin-console.md) | A separate app for platform configuration, users and errors. | 🚧 #1235 |
| 84 | [Workspace home](docs/features/84-workspace-home.md) | The landing page: needs-you, recent pages, activity and agents. | ✅ #1243 |
| 88 | [Notes](docs/features/88-notes.md) | Personal voice notes owned by one person, audited and searchable. | ✅ #1390 |

Features 28 and 29 have design records but no row in the `docs/README.md`
table; features 86 and 89 have a row there without a status cell. Their
status stays `—` here rather than being inferred.

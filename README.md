# Knowledge

A documentation platform that people and agents read and write through one API.

## What it is

Knowledge keeps every page as an immutable revision in a git-style DAG, indexed
into PostgreSQL, a graph and vector store, and object storage. People and agents
read and write the same store over REST and MCP, under the same workspace ACLs.
Containment is Workspace > Project > Page: the workspace is the tenant boundary,
and a project carries one team's review, verification and publishing rules.
Search fuses vector similarity, optional BM25 and graph expansion; changes travel
through branches and merge requests.

## Capabilities

### [Authoring and content](features.md)
- Rich markdown editor
- Page tree and nesting
- Revision history and diffs
- Page templates
- C4 and PlantUML diagrams
### [Search and retrieval](features.md)
- Hybrid search
- Document graph
- Code and web research
- Chat search
- Temporal as-of reads
### [Review, verification and governance](features.md)
- Merge requests and gates
- Quote-anchored review threads
- Page verification
- Knowledge health
- Page permissions
### [Collaboration and notifications](features.md)
- Comments and threads
- Activity feed
- Email and in-app notifications
- Real-time co-editing
- Chat bots
### [AI, agents and memory](features.md)
- AI assistant
- Named agents and triggers
- Agent memory and banks
- Learning loop
- MCP tools and skills
### [Integrations and import](features.md)
- External system connectors
- Document import
- GitHub integration
- Tracker handoff
- Figma embeds
### [Platform and admin](features.md)
- Admin console
- Usage analytics
- Share links and sites
- ZIP, HTML and PDF export
- Enterprise SSO and SCIM

## Quick start

Requires Bun, Node >= 22, Docker Compose and `make`.

```bash
make setup   # env files -> bun install -> infra -> migrations -> build
make dev     # infra + api :3000 + web :5173 + admin :5174 (open :5173/admin) + worker
```

- Web: <http://localhost:5173>
- API docs: <http://localhost:3000/docs>
- Admin: <http://localhost:5173/admin> (the web app proxies `/admin` to the admin app on `:5174`)
- Full setup guide: [configuration.md](configuration.md)

## Connecting an AI client

```bash
npx @hrustalq/knowledge-cli init     # wizard: server, key, knowledge scope, clients and scopes, then install
npx @hrustalq/knowledge-cli doctor   # is the connection still right? (--json for CI)
```

The CLI (`@hrustalq/knowledge-cli`, binary `knowledge`) writes the same files the Connect AI page's curl
installers render — natively on macOS, Linux and Windows — keeps a profile and an install ledger in
`~/.config/knowledge/config.json` (0600), and can take back exactly what it wrote. Record:
[docs/features/93-cli.md](docs/features/93-cli.md).

## Documentation

| Document | Answers |
| --- | --- |
| [plan.md](plan.md) | What we set out to build — design intent and the phased plan. Not retro-edited. |
| [docs/README.md](docs/README.md) | The doc map and the feature table (01–89) with each feature's status. |
| [docs/architecture/README.md](docs/architecture/README.md) | How it is built, one document per logic layer (01–15). |
| [docs/architecture/conventions.md](docs/architecture/conventions.md) | The full code-level rules and gotchas. |
| [docs/architecture/feature-map.md](docs/architecture/feature-map.md) | One dense row per feature: the shipped mechanism and its files. |
| [docs/features/](docs/features/) | The product record, one document per feature. |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Branch policy, commits, release and rollback. |
| [docs/versioning.md](docs/versioning.md) | What the version number promises, and expand/contract. |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each release. |
| [GLOSSARY.md](GLOSSARY.md) | The platform's vocabulary. |
| [.agents/skills/ship-feature/SKILL.md](.agents/skills/ship-feature/SKILL.md) | The ship process, end to end. |
| `make help` | Every Make target, with its description. |

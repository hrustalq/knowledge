# Agent guidance

Read [CLAUDE.md](CLAUDE.md) — the agent operating manual: commands, stack, project structure, testing, the always-on rules, git workflow and boundaries. The full code-level rules and gotchas live in [docs/architecture/conventions.md](docs/architecture/conventions.md), and one dense row per feature (the mechanism and its files) in [docs/architecture/feature-map.md](docs/architecture/feature-map.md).

Project-local skills live in `.agents/skills/`. The `ship-feature` skill mirrors `.claude/skills/ship-feature/`; keep both copies in sync when editing it.

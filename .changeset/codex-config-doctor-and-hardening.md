---
"@timothycrooker/ai-context-config": minor
"@timothycrooker/ai-context-core": minor
"@timothycrooker/ai-context-templates": minor
"@timothycrooker/ai-context-cli": minor
---

Comprehensive P0 + P1 upgrade covering Codex config management, modern MCP schema/adapters, accurate budgets, configurable headers, smarter `doctor`, copy-fallback mirror hardening, single-source schemas, and CLI/migrate fixes:

- **Unified `.codex/config.toml` & modern MCP (`config`, `core`, `cli`):**
  - Manage Codex MCP servers directly inside `.codex/config.toml` via `# BEGIN ai-context:mcp` ... `# END ai-context:mcp` fenced blocks using a zero-dependency section-aware TOML helper; retire `.codex/mcp.toml` redirect (warn in `verify`/`doctor`, clean up on `build --remove-orphans`); detect manual table collisions (`AICTX_MCP_CONFIG_CONFLICT`).
  - Extend MCP schema and Claude/Codex adapters with `stdio.cwd` + `manifest.codex.defaultStdioCwd`, `headers`, `envHeaders`, `bearerTokenEnvVar`, `envVars` (with automatic `KEY: "${KEY}"` routing into Codex `env_vars`), `auth = "oauth"`, and `codex.*` options.
  - Replace blanket `AICTX_MCP_SECRET_LEAK` regex with structured scanning of secret-bearing values (`env`, `headers`/`http_headers`, URL userinfo/query values); throw `AICTX_MCP_REGISTRY_MISSING` when `manifest.mcp.registry` is missing; validate `.ai/mcp.json` in `lint-config`; support `codex` and enforce `scope === "user"` in `mcp install`.
- **Accurate budgets & auto-sizing (`core`, `config`):**
  - Fix `AGENTS.override.md` / `CLAUDE.override.md` replacement semantics and section-aware `project_doc_max_bytes` parsing; separate Codex `AGENTS` budget from Claude `CLAUDE` budget.
  - Add `manifest.codex.projectDocMaxBytes` (`"auto"` or integer) synced by `build` and verified by `verify`, plus `manifest.budgets` (`rootDocMaxBytes`, `scopedDocMaxBytes`, `scopedChainMaxBytes`, `skillFrontmatterMaxBytes`).
- **Configurable generated headers (`core`, `config`):**
  - Dynamically generate kit-awareness file lists from actual manifest/scope outputs; honor `manifest.skills.metaSkill: false`; add `manifest.headers` (`kitNotice`, `claudeNotes`, `scopedIntro`, `buildCommand`); support `claudeOutput: null | false`; fix H1-inside-H2 nesting in `CLAUDE.md`; catch renamed root outputs as orphans.
- **High-signal `doctor` & content lint (`core`, `config`):**
  - Add `manifest.doctor` rules/thresholds/ignorePaths, heading aliases, pointer/router slice detection, fenced-code-aware placeholder scanning, inline `<!-- ai-context-lint-disable -->`, broken-link detection, orphaned source detection, skill health checks, `child_agents_md` checks, stale schema drift checks, and deduplicated/single-load `verify`/`doctor`.
- **Copy-fallback mirrors, single-source schemas, `init`/`migrate`/CLI hardening (`config`, `core`, `templates`, `cli`):**
  - Never mutate `SKILL.md` frontmatter in copy-fallback mirrors; track ownership/freshness via `.ai-context-mirror.json` sidecars across `build`, `verify`, `diff`, `doctor`, and orphan cleanup; attempt Windows junctions before copy fallback.
  - Make `build` truthfully idempotent for skill mirrors, report `upToDate = false` on `--check --remove-orphans`, treat `AICTX_SKILL_MIRROR_CONFLICT` as a hard error, and normalize mirror paths to POSIX.
  - Export canonical schemas (`manifest`, `scopes`, `mcp`) from `@timothycrooker/ai-context-config` and import them in `@timothycrooker/ai-context-templates`.
  - Fix `init --upgrade` (migrate `manifest.json`, refresh schemas, refresh both bundled meta-skills on `--refresh-meta-skill`), `skills create` name/flag pre-validation, `migrate` explicit `execFileSync` path staging + `AICTX_MIGRATE_PLAN_UNAPPLIED`, `--manifest <path>` CLI flags, and `detectTemplate` monorepo markers.

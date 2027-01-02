# CLI Contract

`ai-context` exposes a stable command and exit-code contract.

## Global Exit Codes

- `0`: success
- `1`: command failed validation, generation, verification, or runtime checks

## Commands

### `ai-context init`

- Purpose: scaffold context files from template.
- Flags:
  - `--template <name>`: template name, auto-detected if omitted (`standard` or `monorepo`)
  - `--force`: overwrite existing files
  - `--upgrade`: non-destructive upgrade — migrates existing `manifest.json` (preserving user settings and adding missing `skills` block), refreshes `.ai/context/schemas/*.json`, adds missing template files, and runs `ai-context build` non-fatally
  - `--refresh-meta-skill`: used with `--upgrade`; overwrites both `.ai/skills/ai-context-kit/` and `.ai/skills/ai-context-migrate/` from the latest `@timothycrooker/ai-context-templates` package
- Auto-detection: when `--template` is omitted, detects `monorepo` if `turbo.json`, `pnpm-workspace.yaml`, `nx.json`, `lerna.json`, `package.json#workspaces`, or `devDependencies.turbo` exists; otherwise uses `standard`.
- Success output: `created: <path>` lines + final template confirmation.

### `ai-context templates`

- Purpose: list template names.
- Success output: one template name per line.

### `ai-context build`

- Purpose: generate context outputs, skill mirrors, MCP configs, and synced `.codex/config.toml` settings.
- Flags:
  - `--manifest <path>`: path to `manifest.json` (defaults to `.ai/context/manifest.json`)
  - `--check`: fail if generated output differs from disk (or if `--remove-orphans` finds orphans)
  - `--dry-run`: show planned changes without writing
  - `--remove-orphans`: remove unmanaged generated markdown files, orphaned skill mirrors (symlinks and copy-fallback dirs), and legacy `.codex/mcp.toml`
- Every non-check, non-dry run also removes leftover `.aictx-bak-*` / `.aictx-link-*` files from an interrupted skill mirror upgrade. It removes only what the kit provably created: backups that hold the skill's `.ai-context-mirror.json` marker (or are empty) and links that resolve to the skill's source on disk. Anything else with a similar name is left alone, including a backup whose marker cannot be read. If a leftover or its marker is locked, every command ignores its contents, and `build`, `verify` and `doctor` warn instead of failing.
- Failure behavior:
  - returns `1` when `--check` finds drift or orphans
  - returns `1` for config/content validation errors or skill mirror conflicts (`AICTX_SKILL_MIRROR_CONFLICT`)

### `ai-context verify`

- Purpose: run config lint + build drift + orphan + secret-leak + budget checks.
- Flags:
  - `--manifest <path>`: path to `manifest.json`
  - `--strict-codex-config`: fail if `.codex/config.toml` is missing top-level `project_doc_max_bytes`
- Failure behavior: returns `1` on any verification error (stale outputs, skill mirror conflicts/drift, budget violations, missing MCP registry, secret leaks).

### `ai-context diff`

- Purpose: report pending generated changes.
- Flags:
  - `--manifest <path>`: path to `manifest.json`
- Success behavior:
  - `0` with `No generated changes` when clean
  - `1` and itemized output when drift exists

### `ai-context doctor`

- Purpose: diagnose common setup/config issues, doc budgets, broken links, orphaned sources, skill health, MCP/Codex health, schema drift, and content quality.
- Flags:
  - `--manifest <path>`: path to `manifest.json`
- Checks:
  - All `verify` checks (reported as `issue:` lines, deduplicated)
  - **Advisory diagnostics** (reported as `note:` / `suggestion:` lines, configurable via `manifest.doctor`):
    - Doc-chain byte budget summary and headroom warnings (`>= budgetWarnPercent`, default 80%)
    - Content quality: slices missing Gotchas/Pitfalls/Caveats or Verification/Testing/Checks (skipped for concise pointer/router slices), thin content, placeholders outside fenced code blocks, oversized root modules (supports per-file `<!-- ai-context-lint-disable -->`)
    - Broken internal markdown and skill resource links (ignoring fenced code blocks)
    - Orphaned source markdown files not referenced by any scope
    - Skill health: total YAML frontmatter bytes, `SKILL.md` > `maxSkillLines` (default 500), `excludeAgents` excluding all mirrors
    - MCP & Codex config health: legacy `.codex/mcp.toml`, missing `[features] child_agents_md = true` when scoped `AGENTS.md` files exist
    - Stale repo-local `.ai/context/schemas/*.json` files
- Success behavior: `0` when no issues found. Advisory diagnostics printed as `note:` lines.
- Failure behavior: `1` with `issue:` lines.

### `ai-context lint-config`

- Purpose: validate manifest, scopes, modules, skill scopes/agents, and MCP registry + skill links.
- Flags:
  - `--manifest <path>`: path to `manifest.json`
- Success behavior: `Config lint passed`.
- Failure behavior: `1` with `error:` lines.

### `ai-context skills list`

- Purpose: list discovered skills with their mirror status.
- Exit codes: `0` on success, `1` on error.
- Default output: human-readable text — one skill per block with `name`, `description`, `scope` tag, `source` path, and mirror states.
- `--json` flag: emits valid JSON with shape `{skills: [{name, description, scope, agents, excludeAgents, source, mirrors: [{path, state}]}]}`. `state` is one of `symlink | copy | missing | conflict`. `agents`/`excludeAgents` are `null` when the skill has no agent filter.
- When the manifest has no `skills` block: prints `No skills configured (manifest.skills absent).` (or `{skills: []}` with `--json`).

### `ai-context skills create <name>`

- Purpose: scaffold `.ai/skills/<name>/SKILL.md`, then run `ai-context build` to create mirror symlinks.
- Required args: `name` — kebab-case, max 64 chars, must match `/^[a-z0-9](?:-?[a-z0-9]+)*$/` (no leading, trailing, or consecutive hyphens).
- Flags:
  - `--description <text>`: sets the skill description (defaults to a placeholder if omitted).
  - `--scope <id>`: repeatable; emits mirrors to that scope's mirror locations instead of root. Use `*` for all scopes. Validated before creating directories.
  - `--agents <id>`: repeatable; whitelists agent mirror IDs (e.g. `claude`) so the skill emits only to those agents' mirror directories. Validated before creating directories.
  - `--with-references`: scaffolds `references/example.md` alongside `SKILL.md`.
  - `--with-scripts`: scaffolds `scripts/example.sh` with exec bit set.
- Exit 1 on: invalid name, missing/invalid manifest, manifest without `skills` block, unknown scope/agent, or skill source already exists.

### `ai-context mcp list`

- Purpose: list registered MCP servers from `.ai/mcp.json` with scope, targets, transport, and backing skill.
- Flags:
  - `--json`: emit `{ servers: [...] }` JSON.

### `ai-context mcp install <name> --user [--dry-run]`

- Purpose: install a `scope: "user"` MCP server into each targeted client's user config (`claude mcp add` and/or `codex mcp add`).
- Rejects `scope: "project"` servers (those are generated by `ai-context build`).
- Flags:
  - `--user`: required confirmation for user-scope install.
  - `--dry-run`: print the exact `claude` / `codex` command(s) without executing them.

### `ai-context mcp setup <name>`

- Purpose: run a server's `setup` command or print its OAuth authentication hint.

### `ai-context migrate plan [--force]`

- Purpose: scan `.claude/skills/` and generate a migration plan at `.ai/migration-plan.json`.
- Flags:
  - `--force`: overwrite an existing plan file.
- Exit codes: `0` on success, `1` on precondition failure.
- The plan file is NOT committed automatically — you review and commit it if desired.

### `ai-context migrate status`

- Purpose: report the state of the current migration plan.
- Exit codes: `0` always (no plan is not an error, just informational).

### `ai-context migrate apply [--dry-run]`

- Purpose: execute the migration plan, one git commit per entry, staging only explicit migrated paths (never committing `.ai/migration-plan.json`).
- Flags:
  - `--dry-run`: print what would happen without modifying files or making commits.
- Preconditions (all must be met, else exit 1):
  - Must be a git repository.
  - Working tree must be clean (except for the plan file itself).
  - Manifest must have a `skills` block.
- Exit codes: `0` on success, `1` on precondition failure, `2` on partial apply failure.

### `ai-context migrate clean`

- Purpose: remove an applied migration plan file.
- Refuses with `AICTX_MIGRATE_PLAN_UNAPPLIED` when the plan has not been applied yet.
- Exit codes: `0` on success or when no file present, `1` when plan is unapplied.

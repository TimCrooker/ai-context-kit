# CLI Commands

## Running the CLI

`ai-context` is the canonical command name. If it's not on your PATH:

- **Locally-installed (most common):** `pnpm exec ai-context <subcommand>` or `npx ai-context <subcommand>`
- **From a kit source clone:** `node packages/cli/dist/index.js <subcommand>` (requires the kit to have been built first with `pnpm build`)
- **Globally-installed:** just `ai-context <subcommand>` works

Throughout this doc, examples show `ai-context build` — substitute the appropriate form for your install.

---

All commands are invoked as `ai-context <subcommand>`.

## `init`

Scaffold or upgrade a project with ai-context-kit config files.

```bash
ai-context init
ai-context init --template monorepo
ai-context init --force
ai-context init --upgrade
ai-context init --upgrade --refresh-meta-skill
```

| Flag | Behavior |
|---|---|
| `--template <name>` | Template to apply. Defaults to `auto` (detects `turbo.json`, `pnpm-workspace.yaml`, `nx.json`, `lerna.json`, `package.json#workspaces`). |
| `--force` | Overwrite existing files. Without this, the command refuses to clobber anything. |
| `--upgrade` | Non-destructive upgrade: migrates `manifest.json` (preserving user settings, adding missing `skills`), refreshes `.ai/context/schemas/*.json`, adds missing files, and runs `build`. |
| `--refresh-meta-skill` | In upgrade mode, also refresh both `ai-context-kit` and `ai-context-migrate` bundled skills from the latest templates package. |

---

## `templates`

List available template names.

```bash
ai-context templates
```

---

## `build`

Regenerate all outputs: AGENTS.md, CLAUDE.md, `.claude/rules/*.md`, skill mirrors, `.mcp.json`, and managed sections of `.codex/config.toml`.

```bash
ai-context build
ai-context build --manifest .ai/context/manifest.json
ai-context build --check
ai-context build --dry-run
ai-context build --remove-orphans
```

| Flag | Behavior |
|---|---|
| `--manifest <path>` | Path to `manifest.json` (default `.ai/context/manifest.json`). |
| `--check` | Fail with exit 1 if any output is out of date (or orphans exist with `--remove-orphans`). Does not write files. |
| `--dry-run` | Calculate what would change and print it; don't write anything. |
| `--remove-orphans` | Delete unmanaged generated markdown files, orphaned skill mirrors (symlinks and copy mirrors), and legacy `.codex/mcp.toml`. |

---

## `verify`

Run config lint, build drift check, orphan check, structured MCP secret scan, and byte budget checks. The strictest CI gate.

```bash
ai-context verify
ai-context verify --manifest .ai/context/manifest.json
ai-context verify --strict-codex-config
```

| Flag | Behavior |
|---|---|
| `--manifest <path>` | Path to `manifest.json`. |
| `--strict-codex-config` | Require `.codex/config.toml` with top-level `project_doc_max_bytes`. Without this flag, missing config emits a warning rather than an error. |

---

## `diff`

Preview what `build` would change. Exits 1 if there are pending changes.

```bash
ai-context diff
ai-context diff --manifest .ai/context/manifest.json
```

---

## `doctor`

Diagnose configuration, mirror, budget, link, orphan, skill, MCP/Codex, schema drift, and content quality issues.

```bash
ai-context doctor
ai-context doctor --manifest .ai/context/manifest.json
```

Exits 1 if `issue:` entries are found; prints advisory diagnostics as `note:` lines when healthy.

---

## `lint-config`

Validate manifest structure, scope wiring, module frontmatter, skill scopes/agents, and MCP registry + skill links.

```bash
ai-context lint-config
ai-context lint-config --manifest .ai/context/manifest.json
```

---

## `skills list`

List discovered skills with their mirror states (`symlink`, `copy`, `missing`, or `conflict`).

```bash
ai-context skills list
ai-context skills list --json
```

---

## `skills create`

Scaffold a new skill directory with a valid `SKILL.md` and create its mirrors.

```bash
ai-context skills create my-skill --description "Use when doing X."
ai-context skills create my-skill --description "..." --scope api --scope web
ai-context skills create my-skill --description "..." --agents claude
ai-context skills create my-skill --description "..." --with-references --with-scripts
```

---

## `mcp list` / `mcp install` / `mcp setup`

```bash
ai-context mcp list [--json]
ai-context mcp install <name> --user [--dry-run]
ai-context mcp setup <name>
```

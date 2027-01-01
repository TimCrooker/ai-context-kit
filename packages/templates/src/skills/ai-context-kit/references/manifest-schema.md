# manifest.json Schema

File: `.ai/context/manifest.json`

The manifest is the top-level configuration for ai-context-kit. It tells the kit where to find modules and scopes, where to write outputs, and how to configure skills, MCP, Codex, generated headers, doctor rules, and byte budgets.

## Fields

### `$schema` (optional, string)

JSON Schema reference for editor validation. The kit ships canonical schemas from `@timothycrooker/ai-context-config` into `.ai/context/schemas/`.

```json
"$schema": "./schemas/manifest.schema.json"
```

### `version` (required, must be `1`)

Schema version. Currently only `1` is valid.

### `modulesDir` (required, string)

Path (relative to repo root) where module source files live.

### `scopesFile` (required, string)

Path (relative to repo root) to `scopes.json`.

### `targets` (required, object)

Map of target ID → output path (relative to repo root). **Must include a `root` key.** Other keys define per-scope outputs (usually one per monorepo package).

```json
"targets": {
  "root": "AGENTS.md",
  "api":  "apps/api/AGENTS.md",
  "web":  "apps/web/AGENTS.md"
}
```

The `root` target is the global AGENTS.md that every agent sees, and it is the only target modules compose into. Scoped targets are written from their scope's includes in `scopes.json` — every non-root target must be produced by some scope, or the build fails.

### `claudeOutput` (optional, string | `null` | `false`, default `"CLAUDE.md"`)

Path (relative to repo root) for the generated root `CLAUDE.md`. When omitted, defaults to `"CLAUDE.md"`. Set explicitly to `null` or `false` to disable root `CLAUDE.md` generation.

### `skills` (optional, object)

Enables the skills subsystem. When present, the kit discovers skills in `source` and creates mirrors in every path listed under `mirrors`.

```json
"skills": {
  "source": ".ai/skills",
  "mirrors": [".agents/skills", ".claude/skills"],
  "metaSkill": true
}
```

- `skills.source` (required, string): directory containing `<name>/SKILL.md` subdirectories.
- `skills.mirrors` (required, non-empty string[]): mirror directories relative to each emission root.
- `skills.metaSkill` (optional, boolean, default `true`): when `false`, omits the kit-awareness stanza from generated root docs and skips seeding bundled meta-skills during `init --upgrade`.

### `mcp` (optional, object)

Enables MCP server config generation from a single registry file.

```json
"mcp": {
  "registry": ".ai/mcp.json",
  "clients": ["claude", "codex"]
}
```

- `mcp.registry` (required, string): path to `.ai/mcp.json`. Must exist when `mcp` is configured (`AICTX_MCP_REGISTRY_MISSING` if absent).
- `mcp.clients` (required, non-empty `("claude" | "codex")[]`): active client adapters.

### `codex` (optional, object)

Controls `.codex/config.toml` automation.

```json
"codex": {
  "projectDocMaxBytes": "auto",
  "defaultStdioCwd": "."
}
```

- `codex.projectDocMaxBytes` (optional, `"auto"` | positive integer): `"auto"` computes the exact max UTF-8 byte chain across all `AGENTS(.override).md` hierarchies and syncs top-level `project_doc_max_bytes` in `.codex/config.toml` during `build` (verified by `verify`).
- `codex.defaultStdioCwd` (optional, string): default repo-root-relative working directory for Codex `stdio` MCP servers when `transport.cwd` is omitted (emitted relative to `.codex/`, e.g. `"."` → `".."`).

### `headers` (optional, object)

Customizes generated markdown headers and boilerplate.

```json
"headers": {
  "kitNotice": "compact",
  "claudeNotes": false,
  "scopedIntro": false,
  "buildCommand": "pnpm context:build"
}
```

- `headers.kitNotice`: `"full"` (default when skills + metaSkill enabled), `"compact"` (1 concise line), or `false` (omitted).
- `headers.claudeNotes`: include `## Claude-Specific Notes` in root `CLAUDE.md` (default `true`).
- `headers.scopedIntro`: include `# Scoped Agent Context (Generated)` / `# Scoped Claude Instructions` prose intro in scoped files (default `true`).
- `headers.buildCommand`: command string rendered in headers and notices (default `"ai-context build"`).

### `doctor` (optional, object)

Configures `ai-context doctor` content-lint rules and thresholds.

```json
"doctor": {
  "rules": {
    "requireGotchas": true,
    "requireVerification": true,
    "minLines": 5,
    "maxRootModuleLines": 80,
    "placeholders": true,
    "brokenLinks": true,
    "orphanedSources": true,
    "skillBudgets": true
  },
  "ignorePaths": [".ai/rules/generated/**"],
  "maxSkillLines": 500,
  "budgetWarnPercent": 80
}
```

### `budgets` (optional, object)

Optional strict UTF-8 byte limits enforced in `ai-context verify` and tracked in `ai-context doctor`.

```json
"budgets": {
  "rootDocMaxBytes": 16384,
  "scopedDocMaxBytes": 24576,
  "scopedChainMaxBytes": 65536,
  "skillFrontmatterMaxBytes": 32768
}
```

## Validation

Run `ai-context lint-config` to validate manifest structure, scope wiring, module frontmatter, skill scopes/agents, and MCP registry + skill links. The JSON Schema uses `additionalProperties: false` — unknown fields are flagged by editors.

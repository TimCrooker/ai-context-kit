---
name: ai-context-kit
description: Use when authoring context modules, scopes, or skills in this repo; when adding new agent context; when running `ai-context build/verify/doctor`; or when an agent needs to understand how this repo's AGENTS.md / CLAUDE.md / .claude/rules / .agents/skills / .claude/skills / .codex/config.toml are generated. Triggers on phrases like "add a module", "new scope", "create a skill", "ai-context build", "AGENTS.md is generated", or any question about the .ai/ directory layout.
---

# ai-context-kit

This repo's generated agent context files, skill mirrors, and MCP client configs are all produced by [ai-context-kit](https://github.com/TimCrooker/ai-context-kit) from sources under `.ai/`.

**One rule: edit `.ai/`, never edit generated outputs directly.**

## Quickstart

| You want to... | See |
|---|---|
| Add a new context module (lands in root AGENTS.md/CLAUDE.md) | `references/authoring-modules.md` |
| Add a new scope (per-package context targeting) | `references/authoring-scopes.md` |
| Add a new skill (cross-CLI agent capability) | `references/authoring-skills.md` |
| Understand `.ai/context/manifest.json` | `references/manifest-schema.md` |
| Look up an `ai-context` CLI command | `references/cli-commands.md` |
| Pick what kind of content to put in a module vs a skill vs a slice | `references/content-guide.md` |
| Register an MCP server (fans out to `.mcp.json` & `.codex/config.toml`) | `references/authoring-mcp.md` |

## Authoring workflow (read this first)

When creating or editing a skill, follow this exact sequence:

1. **Create/edit the source** at `.ai/skills/<name>/SKILL.md` — this is the only file you touch.
2. **Run `ai-context build`** from the repo root. **This step is non-optional.** The mirrors at `.agents/skills/<name>` and `.claude/skills/<name>` are NOT real-time-synced — they only exist after you run the build.
3. **Verify** with `ai-context skills list` — your skill should appear with mirror state `symlink` (or `copy` on symlink-restricted systems).

**Easy mode:** `ai-context skills create <name> --description "..."` does all three steps for you. Prefer it over manual scaffold-then-build.

### What NOT to do

- **Do NOT** create files directly in `.agents/skills/<name>/` or `.claude/skills/<name>/`. Those paths are symlinks managed by the kit. A non-managed file or directory there causes `AICTX_SKILL_MIRROR_CONFLICT` in `build`, `verify`, and `doctor`.
- **Do NOT** skip `ai-context build` after creating or editing a skill source. Without it, no agent CLI will discover your skill — the mirrors simply don't exist yet.
- **Do NOT** use `cp`, `ln -s`, or manual `mkdir` on the mirror paths. Always let `ai-context build` manage them.

## After any edit

```bash
ai-context build       # regenerate outputs — always run this after editing .ai/
ai-context verify      # CI-friendly: fails if outputs are stale or budgets fail
ai-context doctor      # diagnose config, mirrors, budgets, links, and content quality
```

## MCP servers

Register MCP servers once in `.ai/mcp.json`; `ai-context build` fans them out to Claude (`.mcp.json`) and Codex (fenced `# BEGIN ai-context:mcp` ... `# END ai-context:mcp` block directly inside `.codex/config.toml`, preserving all manual Codex settings) and lists `context: true` servers in the AGENTS.md/CLAUDE.md catalog. See `references/authoring-mcp.md`.

Principles:

- **One registry, many clients.** Declare a server once; the build emits per-client config. Add a client by listing it in the server's `targets` and `manifest.mcp.clients`.
- **Secrets are references, never literals.** Use `envVars`, `envHeaders`, `bearerTokenEnvVar`, or `${VAR}` in `env`; values resolve from `.ai/secrets.local.env`. `ai-context verify` fails if a credential literal lands in a secret-bearing field of a generated file.
- **Declaration is shared; auth is per-user.** `project`-scope servers are committed; `user`-scope servers are installed per-machine via `ai-context mcp install <name> --user` (supports both Claude and Codex) and authenticated with `/mcp` or `codex mcp login <name>`.
- **Back a server with knowledge, not just config.** Set `skill` (or co-name a `.ai/skills/<name>`) and `context: true` so agents know what the tool is for.

Commands: `ai-context mcp list`, `ai-context mcp install <name> --user`, `ai-context mcp setup <name>`.

## Directory map

| Path | What lives here | Who edits |
|---|---|---|
| `.ai/context/modules/*.md` | Module content (composed into root AGENTS.md/CLAUDE.md) | You |
| `.ai/context/scopes.json` | Scope definitions: which slices go to which targets | You |
| `.ai/context/manifest.json` | Top-level kit configuration (targets, skills, mcp, codex, headers, doctor, budgets) | You |
| `.ai/mcp.json` | MCP server registry (fans out to client configs) | You |
| `.mcp.json`, `.codex/config.toml` (fenced MCP block + optional auto `project_doc_max_bytes`) | Per-client MCP & Codex config | Kit (managed block) |
| `.ai/skills/<name>/` | Skill source (SKILL.md + optional references/, scripts/, assets/) | You |
| `.agents/skills/<name>` | Symlink to `.ai/skills/<name>/` — discovered by Codex, Gemini, Cursor, Goose, etc. | Kit (mirror) |
| `.claude/skills/<name>` | Symlink to `.ai/skills/<name>/` — discovered by Claude Code | Kit (mirror) |
| `.claude/rules/*.md` | Path-glob rule files for Claude (when configured) | Kit (generated) |
| `AGENTS.md`, `CLAUDE.md` (root + scoped) | Aggregated context for agents | Kit (generated) |

## Don't

- Don't edit generated `AGENTS.md` / `CLAUDE.md` / `.claude/rules/*.md` or lines inside `# BEGIN ai-context:mcp` ... `# END ai-context:mcp` — edits get overwritten on next `ai-context build`.
- Don't write skill files directly into `.agents/skills/` or `.claude/skills/` — these are mirrors. Write to `.ai/skills/<name>/`, then run `ai-context build`.
- Don't commit broken symlinks in `.agents/skills/` or `.claude/skills/`. Run `ai-context doctor` to detect them.
- Don't duplicate content between a module and a skill. Modules are always-in-context summary; skills are on-demand depth.

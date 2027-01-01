# Authoring MCP servers

Register Model Context Protocol (MCP) servers once in `.ai/mcp.json`. On `ai-context build`, the kit fans each server out to every agent client's native config and (optionally) advertises it in the AGENTS.md / CLAUDE.md catalog. MCP is the kit's third primitive, alongside context and skills.

## Enable it

Add an `mcp` block to `.ai/context/manifest.json`:

```json
{
  "mcp": { "registry": ".ai/mcp.json", "clients": ["claude", "codex"] }
}
```

`clients` is the set of adapters this repo emits. v1 ships `claude` and `codex`.

## Declare servers

`.ai/mcp.json`:

```json
{
  "$schema": "./context/schemas/mcp.schema.json",
  "version": 1,
  "servers": [
    {
      "name": "posthog",
      "transport": {
        "type": "http",
        "url": "https://mcp.posthog.com/mcp",
        "bearerTokenEnvVar": "POSTHOG_PERSONAL_API_KEY"
      },
      "scope": "project",
      "targets": ["claude", "codex"],
      "skill": "analytics-ops",
      "context": true
    },
    {
      "name": "grafana",
      "transport": {
        "type": "stdio",
        "command": "uvx",
        "args": ["mcp-grafana"],
        "cwd": "."
      },
      "scope": "project",
      "targets": ["claude", "codex"],
      "envVars": ["GRAFANA_URL", "GRAFANA_SERVICE_ACCOUNT_TOKEN"],
      "codex": {
        "startupTimeoutSec": 30,
        "toolTimeoutSec": 60
      }
    },
    {
      "name": "ahrefs",
      "transport": { "type": "http", "url": "https://api.ahrefs.com/mcp/mcp" },
      "scope": "user",
      "targets": ["claude", "codex"],
      "auth": "oauth",
      "context": true
    }
  ]
}
```

Field reference:

| Field | Meaning |
|---|---|
| `name` | Lowercase, hyphenated identifier. Unique. |
| `transport` | `{ "type": "http"\|"sse", "url", "headers"?, "envHeaders"?, "bearerTokenEnvVar"? }` or `{ "type": "stdio", "command", "args"?, "cwd"? }`. |
| `scope` | `project` (committed config) or `user` (per-machine, not committed). |
| `targets` | Which clients get this server (`claude`, `codex`). |
| `auth` | `oauth` \| `env` \| `none`. When `"oauth"`, Codex emits `auth = "oauth"`. |
| `env` | Map of env var values. Pure `KEY: "${KEY}"` entries are automatically routed into Codex `env_vars` instead of literal `[mcp_servers.<name>.env]`. |
| `envVars` | Array of host env var names forwarded to the server (Codex `env_vars`, Claude `env` as `KEY: "${KEY}"`). |
| `skill` | Backing skill name. Defaults to a co-named `.ai/skills/<name>`. |
| `context` | When `true`, list the server in the AGENTS/CLAUDE catalog. |
| `setup` | Optional shell command run by `ai-context mcp setup <name>`. |
| `codex` | Optional Codex-specific settings: `approvalMode`, `enabledTools`, `disabledTools`, `startupTimeoutSec`, `toolTimeoutSec`, `enabled`, `required`. |

## What the build emits

- **Claude** → `.mcp.json` (`mcpServers` map; emits `cwd`, merged `headers` including `envHeaders` + `Authorization: Bearer ${bearerTokenEnvVar}`, and merged `env` including `envVars`).
- **Codex** → managed directly inside `.codex/config.toml` between `# BEGIN ai-context:mcp` and `# END ai-context:mcp` markers, preserving all hand-maintained settings/comments/tables outside the fence. If a manual `[mcp_servers.<name>]` table outside the fence collides with a managed server name, the build throws `AICTX_MCP_CONFIG_CONFLICT`. Legacy `.codex/mcp.toml` files are never emitted and are cleaned up on `ai-context build --remove-orphans`.
- **Catalog** → an "Available MCP servers" block appended to the root AGENTS.md / CLAUDE.md for `context: true` servers, pointing at each server's backing skill.

Only `project`-scope servers are written into committed files.

## Secrets

Never put a literal secret in `env`, `headers`, or `url`. Use `envVars`, `envHeaders`, `bearerTokenEnvVar`, or `${VAR}` references; values resolve from `.ai/secrets.local.env` at the agent's runtime. `ai-context verify` performs structured inspection of secret-bearing fields (`env`, `headers`/`http_headers`, and URL credentials/query values) and fails on leaks (`AICTX_MCP_SECRET_LEAK`) without false-positiving on long env var names, commands, paths, or URL paths.

## User-scope servers

`scope: "user"` servers are personal (your own API keys, not the team's). They are not written into the repo. Install them per-machine:

```bash
ai-context mcp install <name> --user   # runs claude mcp add and/or codex mcp add
ai-context mcp setup <name>            # runs setup, or prints the auth hint
```

Remote/OAuth servers: the kit emits the declaration, but authentication is always per-user — run `/mcp` (Claude) or `codex mcp login <name>` (Codex) after install.

## Commands

```bash
ai-context mcp list                      # show registered servers + backing skills
ai-context mcp install <name> --user     # install a user-scope server (Claude + Codex)
ai-context mcp setup <name>              # run setup / print auth hint
ai-context build                         # (re)generate all client configs
ai-context verify                        # fail if configs are stale or leak secrets
```

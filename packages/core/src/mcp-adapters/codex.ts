import path from "node:path";
import type { McpServer } from "../types.js";
import type { McpAdapter, McpRenderOptions } from "./index.js";
import {
  CODEX_CONFIG_PATH,
  CODEX_MCP_FENCE_BEGIN,
  CODEX_MCP_FENCE_END,
} from "../codex-config.js";
import { toPosix } from "../path-utils.js";

// TOML basic strings share JSON's escaping rules for our charset (URLs, ${VAR},
// command names), so JSON.stringify is a safe serializer for these values.
function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlArray(values: string[]): string {
  return "[" + values.map(tomlString).join(", ") + "]";
}

const TOML_BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;

function tomlKey(key: string): string {
  return TOML_BARE_KEY_RE.test(key) ? key : tomlString(key);
}

function tomlInlineTable(entries: Record<string, string>): string {
  const pairs = Object.keys(entries)
    .sort((a, b) => a.localeCompare(b))
    .map((k) => `${tomlString(k)} = ${tomlString(entries[k]!)}`);
  return `{ ${pairs.join(", ")} }`;
}

function computeCodexRelativeCwd(repoRelCwd: string): string {
  const posix = toPosix(repoRelCwd);
  if (path.posix.isAbsolute(posix) || /^[A-Za-z]:\//.test(posix)) {
    return repoRelCwd;
  }
  const normalized = path.posix.normalize(posix);
  const rel = path.posix.relative("/.codex", path.posix.resolve("/", normalized));
  return rel === "" ? "." : rel;
}

function renderServer(s: McpServer, options?: McpRenderOptions): string {
  const lines: string[] = [`[mcp_servers.${s.name}]`];
  const t = s.transport;

  if (t.type === "stdio") {
    lines.push(`command = ${tomlString(t.command)}`);
    if (t.args && t.args.length) {
      lines.push(`args = ${tomlArray(t.args)}`);
    }
    const effectiveCwd = t.cwd ?? options?.defaultStdioCwd;
    if (effectiveCwd !== undefined) {
      lines.push(`cwd = ${tomlString(computeCodexRelativeCwd(effectiveCwd))}`);
    }
  } else {
    lines.push(`url = ${tomlString(t.url)}`);
    if (t.bearerTokenEnvVar) {
      lines.push(`bearer_token_env_var = ${tomlString(t.bearerTokenEnvVar)}`);
    }
    if (t.headers && Object.keys(t.headers).length > 0) {
      lines.push(`http_headers = ${tomlInlineTable(t.headers)}`);
    }
    if (t.envHeaders && Object.keys(t.envHeaders).length > 0) {
      lines.push(`env_http_headers = ${tomlInlineTable(t.envHeaders)}`);
    }
  }

  if (s.auth === "oauth") {
    lines.push('auth = "oauth"');
  }

  // Forwarded env vars: combine explicit envVars with pure KEY: "${KEY}" passthroughs from server.env.
  const forwardedEnvVars = new Set<string>(s.envVars ?? []);
  const staticEnv: [string, string][] = [];
  for (const [key, value] of Object.entries(s.env ?? {})) {
    if (value === `\${${key}}`) {
      forwardedEnvVars.add(key);
    } else {
      staticEnv.push([key, value]);
    }
  }
  if (forwardedEnvVars.size > 0) {
    lines.push(
      `env_vars = ${tomlArray([...forwardedEnvVars].sort((a, b) => a.localeCompare(b)))}`,
    );
  }

  if (s.codex) {
    if (s.codex.approvalMode !== undefined) {
      lines.push(`default_tools_approval_mode = ${tomlString(s.codex.approvalMode)}`);
    }
    if (s.codex.enabledTools !== undefined) {
      lines.push(`enabled_tools = ${tomlArray(s.codex.enabledTools)}`);
    }
    if (s.codex.disabledTools !== undefined) {
      lines.push(`disabled_tools = ${tomlArray(s.codex.disabledTools)}`);
    }
    if (s.codex.startupTimeoutSec !== undefined) {
      lines.push(`startup_timeout_sec = ${s.codex.startupTimeoutSec}`);
    }
    if (s.codex.toolTimeoutSec !== undefined) {
      lines.push(`tool_timeout_sec = ${s.codex.toolTimeoutSec}`);
    }
    if (s.codex.enabled !== undefined) {
      lines.push(`enabled = ${s.codex.enabled}`);
    }
    if (s.codex.required !== undefined) {
      lines.push(`required = ${s.codex.required}`);
    }
  }

  if (staticEnv.length > 0) {
    staticEnv.sort(([a], [b]) => a.localeCompare(b));
    lines.push(`[mcp_servers.${s.name}.env]`);
    for (const [key, value] of staticEnv) {
      lines.push(`${tomlKey(key)} = ${tomlString(value)}`);
    }
  }

  return lines.join("\n");
}

export function renderCodexMcpTables(
  servers: McpServer[],
  options?: McpRenderOptions,
): string {
  return [...servers]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((server) => renderServer(server, options))
    .join("\n\n");
}

export const codexAdapter: McpAdapter = {
  clientId: "codex",
  projectOutputPath: () => CODEX_CONFIG_PATH,
  render(servers, options) {
    const body = renderCodexMcpTables(servers, options);
    if (!body) {
      return "";
    }
    return `${CODEX_MCP_FENCE_BEGIN}\n${body}\n${CODEX_MCP_FENCE_END}\n`;
  },
};

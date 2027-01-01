import type { McpServer } from "../types.js";
import type { McpAdapter } from "./index.js";
import { MANAGED_JSON_KEY, MANAGED_MARKER } from "./index.js";

function entry(s: McpServer): Record<string, unknown> {
  const t = s.transport;
  const out: Record<string, unknown> =
    t.type === "stdio"
      ? {
          command: t.command,
          ...(t.args && t.args.length ? { args: t.args } : {}),
          ...(t.cwd ? { cwd: t.cwd } : {}),
        }
      : { type: t.type, url: t.url };

  if (t.type !== "stdio") {
    const headers: Record<string, string> = {};
    if (t.headers) {
      for (const [k, v] of Object.entries(t.headers)) {
        headers[k] = v;
      }
    }
    if (t.envHeaders) {
      for (const [headerName, envVar] of Object.entries(t.envHeaders)) {
        headers[headerName] = `\${${envVar}}`;
      }
    }
    if (t.bearerTokenEnvVar && headers.Authorization === undefined) {
      headers.Authorization = `Bearer \${${t.bearerTokenEnvVar}}`;
    }
    if (Object.keys(headers).length > 0) {
      out.headers = headers;
    }
  }

  const mergedEnv: Record<string, string> = { ...(s.env ?? {}) };
  for (const envVar of s.envVars ?? []) {
    if (mergedEnv[envVar] === undefined) {
      mergedEnv[envVar] = `\${${envVar}}`;
    }
  }
  if (Object.keys(mergedEnv).length > 0) {
    out.env = mergedEnv;
  }

  return out;
}

export const claudeAdapter: McpAdapter = {
  clientId: "claude",
  projectOutputPath: () => ".mcp.json",
  render(servers) {
    const mcpServers: Record<string, unknown> = {};
    for (const s of [...servers].sort((a, b) => a.name.localeCompare(b.name))) {
      mcpServers[s.name] = entry(s);
    }
    return JSON.stringify({ [MANAGED_JSON_KEY]: MANAGED_MARKER, mcpServers }, null, 2) + "\n";
  },
};

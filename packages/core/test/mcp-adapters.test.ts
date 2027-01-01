import { describe, it, expect } from "vitest";
import { getAdapter, allClients } from "../src/mcp-adapters/index.js";
import { claudeAdapter } from "../src/mcp-adapters/claude.js";
import { codexAdapter } from "../src/mcp-adapters/codex.js";
import type { McpServer } from "../src/types.js";

describe("adapter registry", () => {
  it("returns the claude adapter", () => {
    const a = getAdapter("claude");
    expect(a.clientId).toBe("claude");
    expect(a.projectOutputPath()).toBe(".mcp.json");
  });

  it("returns the codex adapter", () => {
    expect(getAdapter("codex").projectOutputPath()).toBe(".codex/config.toml");
  });

  it("lists all known clients", () => {
    expect(allClients().sort()).toEqual(["claude", "codex"]);
  });

  it("throws on an unknown client", () => {
    // @ts-expect-error testing runtime guard with an invalid client id
    expect(() => getAdapter("nope")).toThrow(/No MCP adapter/);
  });
});

describe("claude adapter", () => {
  it("renders .mcp.json with mcpServers, ${VAR} preserved, and a managed marker", () => {
    const servers: McpServer[] = [
      {
        name: "posthog",
        transport: { type: "http", url: "https://mcp.posthog.com/mcp" },
        scope: "project",
        targets: ["claude"],
        env: { POSTHOG_PERSONAL_API_KEY: "${POSTHOG_PERSONAL_API_KEY}" },
      },
      {
        name: "grafana",
        transport: { type: "stdio", command: "uvx", args: ["mcp-grafana"], cwd: "apps/api" },
        scope: "project",
        targets: ["claude"],
        envVars: ["GRAFANA_URL"],
      },
    ];
    const out = claudeAdapter.render(servers);
    const parsed = JSON.parse(out);
    expect(parsed._generated).toContain("ai-context");
    expect(parsed.mcpServers.posthog).toEqual({
      type: "http",
      url: "https://mcp.posthog.com/mcp",
      env: { POSTHOG_PERSONAL_API_KEY: "${POSTHOG_PERSONAL_API_KEY}" },
    });
    expect(parsed.mcpServers.grafana).toEqual({
      command: "uvx",
      args: ["mcp-grafana"],
      cwd: "apps/api",
      env: { GRAFANA_URL: "${GRAFANA_URL}" },
    });
  });

  it("emits headers, envHeaders, and bearerTokenEnvVar into .mcp.json headers", () => {
    const out = claudeAdapter.render([
      {
        name: "api-mcp",
        transport: {
          type: "http",
          url: "https://mcp.example.com/v1",
          headers: { "X-Region": "us-east" },
          envHeaders: { "X-Api-Key": "API_KEY" },
          bearerTokenEnvVar: "BEARER_TOKEN",
        },
        scope: "project",
        targets: ["claude"],
      },
    ]);
    const srv = JSON.parse(out).mcpServers["api-mcp"];
    expect(srv.headers).toEqual({
      "X-Region": "us-east",
      "X-Api-Key": "${API_KEY}",
      Authorization: "Bearer ${BEARER_TOKEN}",
    });
  });

  it("sorts servers by name for stable output", () => {
    const out = claudeAdapter.render([
      { name: "zeta", transport: { type: "http", url: "u" }, scope: "project", targets: ["claude"] },
      { name: "alpha", transport: { type: "http", url: "u" }, scope: "project", targets: ["claude"] },
    ]);
    const keys = Object.keys(JSON.parse(out).mcpServers);
    expect(keys).toEqual(["alpha", "zeta"]);
  });
});

describe("codex adapter", () => {
  it("routes pure ${KEY} env entries into env_vars and keeps static env in [mcp_servers.<name>.env]", () => {
    const out = codexAdapter.render([
      {
        name: "grafana",
        transport: { type: "stdio", command: "uvx", args: ["mcp-grafana"], cwd: "." },
        scope: "project",
        targets: ["codex"],
        env: { GRAFANA_URL: "${GRAFANA_URL}", LOG_LEVEL: "info" },
        envVars: ["EXTRA_VAR"],
      },
    ]);
    expect(out).toContain("# BEGIN ai-context:mcp");
    expect(out).toContain("# END ai-context:mcp");
    expect(out).toContain("[mcp_servers.grafana]");
    expect(out).toContain('command = "uvx"');
    expect(out).toContain('args = ["mcp-grafana"]');
    expect(out).toContain('cwd = ".."');
    expect(out).toContain('env_vars = ["EXTRA_VAR", "GRAFANA_URL"]');
    expect(out).toContain("[mcp_servers.grafana.env]");
    expect(out).toContain('LOG_LEVEL = "info"');
    expect(out).not.toContain('GRAFANA_URL = "${GRAFANA_URL}"');
  });

  it("applies defaultStdioCwd relative to .codex/ when transport.cwd is omitted", () => {
    const out = codexAdapter.render(
      [
        {
          name: "local-tool",
          transport: { type: "stdio", command: "node", args: ["scripts/mcp.js"] },
          scope: "project",
          targets: ["codex"],
        },
      ],
      { defaultStdioCwd: "apps/api" },
    );
    expect(out).toContain('cwd = "../apps/api"');
  });

  it("renders http server with modern Codex keys and no stale version comment", () => {
    const out = codexAdapter.render([
      {
        name: "posthog",
        transport: {
          type: "http",
          url: "https://mcp.posthog.com/mcp",
          headers: { "X-App": "web" },
          envHeaders: { "X-Org-Key": "ORG_KEY" },
          bearerTokenEnvVar: "POSTHOG_TOKEN",
        },
        scope: "project",
        targets: ["codex"],
        auth: "oauth",
        codex: {
          approvalMode: "auto",
          enabledTools: ["query_run"],
          disabledTools: ["delete_all"],
          startupTimeoutSec: 30,
          toolTimeoutSec: 60,
          enabled: true,
          required: false,
        },
      },
    ]);
    expect(out).toContain("[mcp_servers.posthog]");
    expect(out).toContain('url = "https://mcp.posthog.com/mcp"');
    expect(out).not.toContain("version-dependent");
    expect(out).toContain('bearer_token_env_var = "POSTHOG_TOKEN"');
    expect(out).toContain('http_headers = { "X-App" = "web" }');
    expect(out).toContain('env_http_headers = { "X-Org-Key" = "ORG_KEY" }');
    expect(out).toContain('auth = "oauth"');
    expect(out).toContain('default_tools_approval_mode = "auto"');
    expect(out).toContain('enabled_tools = ["query_run"]');
    expect(out).toContain('disabled_tools = ["delete_all"]');
    expect(out).toContain("startup_timeout_sec = 30");
    expect(out).toContain("tool_timeout_sec = 60");
    expect(out).toContain("enabled = true");
    expect(out).toContain("required = false");
  });

  it("preserves absolute cwd as-is and computes relative cwd against virtual /.codex root", () => {
    const out = codexAdapter.render([
      {
        name: "abs-posix",
        transport: { type: "stdio", command: "node", cwd: "/opt/mcp/server" },
        scope: "project",
        targets: ["codex"],
      },
      {
        name: "in-codex",
        transport: { type: "stdio", command: "node", cwd: ".codex" },
        scope: "project",
        targets: ["codex"],
      },
      {
        name: "rel-sub",
        transport: { type: "stdio", command: "node", cwd: "./apps/api" },
        scope: "project",
        targets: ["codex"],
      },
    ]);
    expect(out).toContain('[mcp_servers.abs-posix]\ncommand = "node"\ncwd = "/opt/mcp/server"');
    expect(out).toContain('[mcp_servers.in-codex]\ncommand = "node"\ncwd = "."');
    expect(out).toContain('[mcp_servers.rel-sub]\ncommand = "node"\ncwd = "../apps/api"');
  });

  it("sorts [mcp_servers.<name>.env] keys deterministically and quotes non-bare TOML keys", () => {
    const out = codexAdapter.render([
      {
        name: "env-server",
        transport: { type: "stdio", command: "node" },
        scope: "project",
        targets: ["codex"],
        env: {
          Z_KEY: "last",
          "APP.ENV": "production",
          A_KEY: "first",
          "MY KEY": "spaced",
          "BARE-KEY_1": "ok",
        },
      },
    ]);
    const envBlockStart = out.indexOf("[mcp_servers.env-server.env]");
    expect(envBlockStart).toBeGreaterThan(-1);
    const envBlock = out.slice(envBlockStart);
    expect(envBlock).toContain(
      [
        "[mcp_servers.env-server.env]",
        'A_KEY = "first"',
        '"APP.ENV" = "production"',
        'BARE-KEY_1 = "ok"',
        '"MY KEY" = "spaced"',
        'Z_KEY = "last"',
      ].join("\n"),
    );
  });
});

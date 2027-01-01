import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAll, doctor, lintConfig, verifyAll } from "../src/engine.js";
import { loadMcpRegistry } from "../src/mcp.js";
import { loadManifest } from "../src/config.js";
import { ContextError } from "../src/errors.js";

let tmp: string;

function writeManifest(extra: Record<string, unknown> = {}): void {
  fs.writeFileSync(
    path.join(tmp, ".ai/context/manifest.json"),
    JSON.stringify({
      version: 1,
      modulesDir: ".ai/context/modules",
      scopesFile: ".ai/context/scopes.json",
      targets: { root: "AGENTS.md" },
      mcp: { registry: ".ai/mcp.json", clients: ["claude", "codex"] },
      ...extra,
    }),
  );
}

function writeRegistry(servers: unknown[]): void {
  fs.writeFileSync(path.join(tmp, ".ai/mcp.json"), JSON.stringify({ version: 1, servers }));
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aickit-mcp-int-"));
  fs.mkdirSync(path.join(tmp, ".ai/context/modules"), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, ".ai/context/modules/010-overview.md"),
    "---\nid: overview\ntargets: [root]\norder: 10\n---\n\n# Overview\n\nContent.\n",
  );
  fs.writeFileSync(path.join(tmp, ".ai/context/scopes.json"), JSON.stringify({ version: 1, scopes: [] }));
  writeManifest();
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("build emits MCP config", () => {
  it("writes .mcp.json and fenced .codex/config.toml from the registry", () => {
    writeRegistry([
      { name: "posthog", transport: { type: "http", url: "https://mcp.posthog.com/mcp" }, scope: "project", targets: ["claude", "codex"] },
    ]);
    buildAll(tmp);
    const claude = JSON.parse(fs.readFileSync(path.join(tmp, ".mcp.json"), "utf8"));
    expect(claude.mcpServers.posthog.url).toBe("https://mcp.posthog.com/mcp");
    expect(claude._generated).toContain("ai-context");
    const codex = fs.readFileSync(path.join(tmp, ".codex/config.toml"), "utf8");
    expect(codex).toContain("# BEGIN ai-context:mcp");
    expect(codex).toContain("[mcp_servers.posthog]");
    expect(codex).toContain("# END ai-context:mcp");
  });

  it("injects the catalog block into AGENTS.md for context:true servers", () => {
    writeRegistry([
      { name: "posthog", transport: { type: "http", url: "https://mcp.posthog.com/mcp" }, scope: "project", targets: ["claude"], context: true },
    ]);
    buildAll(tmp);
    const agents = fs.readFileSync(path.join(tmp, "AGENTS.md"), "utf8");
    expect(agents).toContain("Available MCP servers");
    expect(agents).toContain("**posthog**");
  });

  it("excludes user-scope servers from committed configs", () => {
    writeRegistry([
      { name: "ahrefs", transport: { type: "http", url: "https://api.ahrefs.com/mcp/mcp" }, scope: "user", targets: ["claude"] },
    ]);
    buildAll(tmp);
    const claude = JSON.parse(fs.readFileSync(path.join(tmp, ".mcp.json"), "utf8"));
    expect(claude.mcpServers.ahrefs).toBeUndefined();
  });

  it("is idempotent — a second build reports up to date", () => {
    writeRegistry([
      { name: "posthog", transport: { type: "http", url: "https://mcp.posthog.com/mcp" }, scope: "project", targets: ["claude", "codex"] },
    ]);
    buildAll(tmp);
    const second = buildAll(tmp);
    expect(second.upToDate).toBe(true);
  });

  it("skips MCP entirely when manifest.mcp is absent", () => {
    fs.writeFileSync(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({ version: 1, modulesDir: ".ai/context/modules", scopesFile: ".ai/context/scopes.json", targets: { root: "AGENTS.md" } }),
    );
    buildAll(tmp);
    expect(fs.existsSync(path.join(tmp, ".mcp.json"))).toBe(false);
  });

  it("throws AICTX_MCP_REGISTRY_MISSING when manifest.mcp.registry does not exist", () => {
    const mfst = loadManifest(tmp);
    try {
      loadMcpRegistry(tmp, mfst);
      expect.fail("expected AICTX_MCP_REGISTRY_MISSING");
    } catch (err) {
      expect(err).toBeInstanceOf(ContextError);
      expect((err as ContextError).code).toBe("AICTX_MCP_REGISTRY_MISSING");
    }

    const lint = lintConfig(tmp);
    expect(lint.ok).toBe(false);
    expect(lint.errors.join("\n")).toContain("AICTX_MCP_REGISTRY_MISSING");
  });

  it("warns on legacy .codex/mcp.toml in verify/doctor and removes it on build --remove-orphans", () => {
    writeRegistry([
      { name: "posthog", transport: { type: "http", url: "https://mcp.posthog.com/mcp" }, scope: "project", targets: ["codex"] },
    ]);
    buildAll(tmp);
    fs.writeFileSync(
      path.join(tmp, ".codex/mcp.toml"),
      "# ai-context: do not edit; generated from .ai/mcp.json\n\n[mcp_servers.old]\ncommand = \"x\"\n",
    );

    const v = verifyAll(tmp);
    expect(v.ok).toBe(true);
    expect(v.warnings.join("\n")).toContain(".codex/mcp.toml");

    const d = doctor(tmp);
    expect(d.issues).toEqual([]);
    expect(d.suggestions.join("\n")).toContain(".codex/mcp.toml");

    const removed = buildAll(tmp, { removeOrphans: true });
    expect(removed.removed).toContain(".codex/mcp.toml");
    expect(fs.existsSync(path.join(tmp, ".codex/mcp.toml"))).toBe(false);
  });
});

describe("verify covers MCP staleness and structured secret scanning", () => {
  it("fails when .mcp.json is stale relative to the registry", () => {
    writeRegistry([
      { name: "posthog", transport: { type: "http", url: "https://mcp.posthog.com/mcp" }, scope: "project", targets: ["claude"] },
    ]);
    buildAll(tmp);
    writeRegistry([
      { name: "posthog", transport: { type: "http", url: "https://mcp.posthog.com/mcp" }, scope: "project", targets: ["claude"] },
      { name: "grafana", transport: { type: "stdio", command: "uvx", args: ["mcp-grafana"] }, scope: "project", targets: ["claude"] },
    ]);
    const res = verifyAll(tmp, {});
    expect(res.ok).toBe(false);
    expect(res.errors.join("\n")).toMatch(/out of date/);
  });

  it("does NOT false-positive on long env var names, command paths, or URL paths", () => {
    writeRegistry([
      {
        name: "long-names",
        transport: {
          type: "stdio",
          command: "node_modules/.bin/very-long-package-name-react-native-ai-devtools-server",
          args: ["--config-path=/very/long/path/to/some-organization-analytics-config.json"],
          cwd: ".",
        },
        scope: "project",
        targets: ["claude", "codex"],
        env: {
          VERY_LONG_ENVIRONMENT_VARIABLE_NAME_FOR_POSTHOG_PERSONAL_API_KEY:
            "${VERY_LONG_ENVIRONMENT_VARIABLE_NAME_FOR_POSTHOG_PERSONAL_API_KEY}",
        },
      },
      {
        name: "long-url",
        transport: {
          type: "http",
          url: "https://mcp.example.com/v1/workspaces/organization-analytics-connector-endpoint-service/mcp",
          bearerTokenEnvVar: "SUPER_LONG_BEARER_TOKEN_ENVIRONMENT_VARIABLE_NAME_HERE",
        },
        scope: "project",
        targets: ["claude", "codex"],
      },
    ]);
    buildAll(tmp);
    const res = verifyAll(tmp, {});
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("fails when a generated config contains a resolved secret literal in env or headers", () => {
    writeRegistry([
      { name: "posthog", transport: { type: "http", url: "https://mcp.posthog.com/mcp" }, scope: "project", targets: ["claude", "codex"] },
    ]);
    buildAll(tmp);
    // Simulate a leak in .mcp.json
    fs.writeFileSync(
      path.join(tmp, ".mcp.json"),
      JSON.stringify(
        {
          _generated: "ai-context: do not edit; generated from .ai/mcp.json",
          mcpServers: {
            posthog: {
              type: "http",
              url: "https://mcp.posthog.com/mcp",
              env: { TOKEN: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
            },
          },
        },
        null,
        2,
      ) + "\n",
    );
    const res = verifyAll(tmp, {});
    expect(res.ok).toBe(false);
    expect(res.errors.join("\n")).toContain("AICTX_MCP_SECRET_LEAK");

    // Reset .mcp.json and simulate a leak in .codex/config.toml http_headers
    buildAll(tmp);
    const codexPath = path.join(tmp, ".codex/config.toml");
    const codexText = fs.readFileSync(codexPath, "utf8").replace(
      'url = "https://mcp.posthog.com/mcp"',
      'url = "https://mcp.posthog.com/mcp"\nhttp_headers = { "Authorization" = "Bearer sk-1234567890abcdef1234" }',
    );
    fs.writeFileSync(codexPath, codexText);
    const resCodex = verifyAll(tmp, {});
    expect(resCodex.ok).toBe(false);
    expect(resCodex.errors.join("\n")).toContain("AICTX_MCP_SECRET_LEAK");
  });
});

describe("dogfood: list-forge's real servers", () => {
  it("posthog + grafana + rn-debugger produce stable per-client configs", () => {
    writeRegistry([
      {
        name: "posthog",
        transport: { type: "http", url: "https://mcp.posthog.com/mcp" },
        scope: "project",
        targets: ["claude", "codex"],
        env: { POSTHOG_PERSONAL_API_KEY: "${POSTHOG_PERSONAL_API_KEY}" },
        skill: "analytics-ops",
        context: true,
      },
      {
        name: "grafana",
        transport: { type: "stdio", command: "uvx", args: ["mcp-grafana"] },
        scope: "project",
        targets: ["claude", "codex"],
        env: { GRAFANA_URL: "${GRAFANA_URL}", GRAFANA_SERVICE_ACCOUNT_TOKEN: "${GRAFANA_SERVICE_ACCOUNT_TOKEN}" },
      },
      {
        name: "rn-debugger",
        transport: { type: "stdio", command: "node_modules/.bin/react-native-ai-devtools" },
        scope: "project",
        targets: ["claude"],
      },
    ]);
    fs.mkdirSync(path.join(tmp, ".ai/skills/analytics-ops"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".ai/skills/analytics-ops/SKILL.md"),
      "---\nname: analytics-ops\ndescription: PostHog + Grafana ops\n---\n\n# Analytics Ops\n",
    );
    fs.writeFileSync(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md" },
        skills: { source: ".ai/skills", mirrors: [".agents/skills", ".claude/skills"] },
        mcp: { registry: ".ai/mcp.json", clients: ["claude", "codex"] },
        codex: { defaultStdioCwd: "." },
      }),
    );
    buildAll(tmp);

    const claude = JSON.parse(fs.readFileSync(path.join(tmp, ".mcp.json"), "utf8"));
    expect(Object.keys(claude.mcpServers).sort()).toEqual(["grafana", "posthog", "rn-debugger"]);
    expect(claude.mcpServers.posthog.env.POSTHOG_PERSONAL_API_KEY).toBe("${POSTHOG_PERSONAL_API_KEY}");
    expect(claude.mcpServers["rn-debugger"]).toEqual({ command: "node_modules/.bin/react-native-ai-devtools" });

    const codex = fs.readFileSync(path.join(tmp, ".codex/config.toml"), "utf8");
    expect(codex).toContain("[mcp_servers.grafana]");
    expect(codex).toContain('cwd = ".."');
    expect(codex).toContain('env_vars = ["GRAFANA_SERVICE_ACCOUNT_TOKEN", "GRAFANA_URL"]');
    expect(codex).toContain("[mcp_servers.posthog]");
    expect(codex).not.toContain("rn-debugger");

    const agents = fs.readFileSync(path.join(tmp, "AGENTS.md"), "utf8");
    expect(agents).toContain("**posthog**");
    expect(agents).toContain("`analytics-ops` skill");
  });
});

describe("diff covers MCP outputs", () => {
  it("reports .mcp.json as create then clean after build", async () => {
    const { diffGenerated } = await import("../src/engine.js");
    writeRegistry([
      { name: "posthog", transport: { type: "http", url: "https://mcp.posthog.com/mcp" }, scope: "project", targets: ["claude"] },
    ]);
    const before = diffGenerated(tmp);
    expect(before.items.some((i) => i.path === ".mcp.json" && i.type === "create")).toBe(true);
    buildAll(tmp);
    const after = diffGenerated(tmp);
    expect(after.items.some((i) => i.path === ".mcp.json")).toBe(false);
  });
});

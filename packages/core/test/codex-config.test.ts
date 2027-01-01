import { describe, expect, it } from "vitest";
import {
  CODEX_MCP_FENCE_BEGIN,
  CODEX_MCP_FENCE_END,
  extractCodexMcpSecretCandidates,
  hasChildAgentsMdEnabled,
  mergeCodexMcpBlock,
  parseTomlDocument,
  parseTopLevelProjectDocMaxBytes,
  upsertTopLevelProjectDocMaxBytes,
} from "../src/codex-config.js";
import { scanGeneratedMcpSecrets } from "../src/mcp.js";
import { ContextError } from "../src/errors.js";

describe("codex-config TOML helpers", () => {
  it("parses top-level project_doc_max_bytes while ignoring inline comments and table sections", () => {
    const toml = [
      "# Top comment",
      "project_doc_max_bytes = 65536 # inline comment",
      "",
      "[features]",
      "project_doc_max_bytes = 1234",
      "child_agents_md = true",
      "",
    ].join("\n");
    expect(parseTopLevelProjectDocMaxBytes(toml)).toBe(65536);
    expect(hasChildAgentsMdEnabled(toml)).toBe(true);
  });

  it("returns null when project_doc_max_bytes appears only inside a [table]", () => {
    const toml = [
      "[features]",
      "project_doc_max_bytes = 65536",
      'note = "project_doc_max_bytes = 99999"',
      "",
    ].join("\n");
    expect(parseTopLevelProjectDocMaxBytes(toml)).toBeNull();
  });

  it("supports underscore numeric separators and multiline strings", () => {
    const toml = [
      'banner = """',
      "[fake_table]",
      "project_doc_max_bytes = 10",
      '"""',
      "project_doc_max_bytes = 65_536",
      "features.child_agents_md = true",
      "",
    ].join("\n");
    expect(parseTopLevelProjectDocMaxBytes(toml)).toBe(65536);
    expect(hasChildAgentsMdEnabled(toml)).toBe(true);
  });

  it("replaces fenced MCP block in place, preserving comments and tables above and below", () => {
    const existing = [
      "# Header comment",
      "project_doc_max_bytes = 32768",
      "",
      CODEX_MCP_FENCE_BEGIN,
      "[mcp_servers.old]",
      'command = "old"',
      CODEX_MCP_FENCE_END,
      "",
      "[features]",
      "child_agents_md = true",
      "",
    ].join("\n");

    const merged = mergeCodexMcpBlock(
      existing,
      '[mcp_servers.new]\ncommand = "new"',
      ["new"],
    );

    expect(merged).toContain("# Header comment");
    expect(merged).toContain("project_doc_max_bytes = 32768");
    expect(merged).toContain("[mcp_servers.new]");
    expect(merged).not.toContain("[mcp_servers.old]");
    expect(merged).toContain("[features]\nchild_agents_md = true");
  });

  it("removes fenced block cleanly without dangling blank lines when zero servers target codex", () => {
    const existing = [
      "project_doc_max_bytes = 32768",
      "",
      CODEX_MCP_FENCE_BEGIN,
      "[mcp_servers.old]",
      'command = "old"',
      CODEX_MCP_FENCE_END,
      "",
      "[features]",
      "child_agents_md = true",
      "",
    ].join("\n");

    const merged = mergeCodexMcpBlock(existing, "", []);
    expect(merged).toBe(
      "project_doc_max_bytes = 32768\n\n[features]\nchild_agents_md = true\n",
    );
  });

  it("upgrades legacy standalone file while preserving any non-MCP settings", () => {
    const legacy = [
      "# ai-context: do not edit; generated from .ai/mcp.json",
      "project_doc_max_bytes = 40000",
      "",
      "[mcp_servers.old]",
      'command = "old"',
      "",
    ].join("\n");

    const merged = mergeCodexMcpBlock(
      legacy,
      '[mcp_servers.fresh]\ncommand = "fresh"',
      ["fresh"],
    );
    expect(merged).toContain("project_doc_max_bytes = 40000");
    expect(merged).toContain(CODEX_MCP_FENCE_BEGIN);
    expect(merged).toContain("[mcp_servers.fresh]");
    expect(merged).not.toContain("[mcp_servers.old]");
  });

  it("throws AICTX_MCP_CONFIG_CONFLICT on manual table collision outside fence", () => {
    const existing = [
      'project_root_markers = [".git"]',
      "",
      '[mcp_servers."posthog"]',
      'url = "https://manual.example.com"',
      "",
    ].join("\n");

    try {
      mergeCodexMcpBlock(
        existing,
        '[mcp_servers.posthog]\nurl = "https://mcp.posthog.com/mcp"',
        ["posthog"],
      );
      expect.fail("expected conflict error");
    } catch (err) {
      expect(err).toBeInstanceOf(ContextError);
      expect((err as ContextError).code).toBe("AICTX_MCP_CONFIG_CONFLICT");
    }
  });

  it("upserts top-level project_doc_max_bytes preserving inline comments", () => {
    const existing = [
      'project_root_markers = [".git"]',
      "project_doc_max_bytes = 10000 # auto-managed",
      "",
      "[features]",
      "child_agents_md = true",
      "",
    ].join("\n");

    const updated = upsertTopLevelProjectDocMaxBytes(existing, 24576);
    expect(updated).toContain("project_doc_max_bytes = 24576 # auto-managed");
    expect(updated).toContain("[features]\nchild_agents_md = true");
  });

  it("inserts top-level project_doc_max_bytes before first table when absent", () => {
    const existing = ['project_root_markers = [".git"]', "", "[features]", "child_agents_md = true", ""].join("\n");
    const updated = upsertTopLevelProjectDocMaxBytes(existing, 12345);
    expect(parseTopLevelProjectDocMaxBytes(updated)).toBe(12345);
    expect(updated.indexOf("project_doc_max_bytes = 12345")).toBeLessThan(
      updated.indexOf("[features]"),
    );
  });

  it("extracts only secret-bearing MCP values (env, http_headers, url), ignoring commands/args/env_vars", () => {
    const toml = [
      "[mcp_servers.demo]",
      'command = "node_modules/.bin/super-long-executable-name-over-forty-characters-long"',
      'args = ["--token-env-name-super-long-identifier-over-forty-characters"]',
      'url = "https://mcp.example.com/v1/workspaces/very-long-workspace-path-segment-here/mcp"',
      'http_headers = { "X-Custom" = "safe", "Authorization" = "Bearer sk-1234567890abcdef" }',
      'env_vars = ["VERY_LONG_ENV_VAR_NAME_THAT_EXCEEDS_FORTY_CHARS_EASILY"]',
      "[mcp_servers.demo.env]",
      'STATIC_KEY = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"',
      "",
    ].join("\n");
    const candidates = extractCodexMcpSecretCandidates(toml);
    const fields = candidates.map((c) => c.field);
    expect(fields).toContain("url");
    expect(fields).toContain("http_headers.Authorization");
    expect(fields).toContain("env.STATIC_KEY");
    expect(fields).not.toContain("command");
    expect(fields).not.toContain("args");
    expect(fields).not.toContain("env_vars");
  });

  it("throws AICTX_MCP_CONFIG_CONFLICT on [mcp_servers] inline-table and dotted-root collisions", () => {
    const tableInline = [
      "[mcp_servers]",
      'my-server = { command = "x" }',
      "",
    ].join("\n");
    try {
      mergeCodexMcpBlock(tableInline, '[mcp_servers.my-server]\ncommand = "managed"', ["my-server"]);
      expect.fail("expected conflict error for [mcp_servers] inline table");
    } catch (err) {
      expect(err).toBeInstanceOf(ContextError);
      expect((err as ContextError).code).toBe("AICTX_MCP_CONFIG_CONFLICT");
    }

    const dottedRoot = 'mcp_servers.my-server = { command = "x" }\n';
    try {
      mergeCodexMcpBlock(dottedRoot, '[mcp_servers.my-server]\ncommand = "managed"', ["my-server"]);
      expect.fail("expected conflict error for dotted-root inline table");
    } catch (err) {
      expect(err).toBeInstanceOf(ContextError);
      expect((err as ContextError).code).toBe("AICTX_MCP_CONFIG_CONFLICT");
    }

    // Unrelated manual server under [mcp_servers] does NOT collide
    const nonColliding = '[mcp_servers]\nother-server = { command = "y" }\n';
    const merged = mergeCodexMcpBlock(
      nonColliding,
      '[mcp_servers.my-server]\ncommand = "managed"',
      ["my-server"],
    );
    expect(merged).toContain('other-server = { command = "y" }');
    expect(merged).toContain("[mcp_servers.my-server]");
  });

  it("handles 4-quote and 5-quote TOML multiline string endings and strips trailing comments", () => {
    const toml = [
      'four_basic = """hello "world"""" # trailing comment 1',
      'five_basic = """hello ""world""""" # trailing comment 2',
      "four_lit = '''hello 'world'''' # trailing comment 3",
      "five_lit = '''hello ''world''''' # trailing comment 4",
      'multiline_four = """',
      'line with "quote"""" # comment after close',
      "project_doc_max_bytes = 50000",
      "",
    ].join("\n");

    const doc = parseTomlDocument(toml);
    const byKey = Object.fromEntries(doc.assignments.map((a) => [a.key, a.rawValue]));
    expect(byKey.four_basic).toBe('"""hello "world""""');
    expect(byKey.five_basic).toBe('"""hello ""world"""""');
    expect(byKey.four_lit).toBe("'''hello 'world''''");
    expect(byKey.five_lit).toBe("'''hello ''world'''''");
    expect(parseTopLevelProjectDocMaxBytes(toml)).toBe(50000);
  });

  it("extracts inline env = { ... } secret candidates under [mcp_servers.<name>]", () => {
    const toml = [
      "[mcp_servers.demo]",
      'command = "node"',
      'env = { TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789", LOG_LEVEL = "info" }',
      "",
    ].join("\n");
    const candidates = extractCodexMcpSecretCandidates(toml);
    expect(candidates).toEqual(
      expect.arrayContaining([
        {
          server: "demo",
          field: "env.TOKEN",
          value: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
          isUrl: false,
        },
        {
          server: "demo",
          field: "env.LOG_LEVEL",
          value: "info",
          isUrl: false,
        },
      ]),
    );
    const leaks = scanGeneratedMcpSecrets(".codex/config.toml", toml);
    expect(leaks).toEqual([".codex/config.toml (mcp_servers.demo.env.TOKEN)"]);
  });
});

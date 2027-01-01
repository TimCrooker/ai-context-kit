import { describe, it, expect } from "vitest";
import { isSecretLiteralValue, parseMcpRegistry } from "../src/mcp.js";

describe("parseMcpRegistry", () => {
  it("parses a valid registry", () => {
    const raw = JSON.stringify({
      version: 1,
      servers: [
        {
          name: "posthog",
          transport: { type: "http", url: "https://mcp.posthog.com/mcp" },
          scope: "project",
          targets: ["claude", "codex"],
          env: { POSTHOG_PERSONAL_API_KEY: "${POSTHOG_PERSONAL_API_KEY}" },
        },
      ],
    });
    const reg = parseMcpRegistry(raw, ".ai/mcp.json");
    expect(reg.servers[0]!.name).toBe("posthog");
  });

  it("accepts a stdio transport", () => {
    const raw = JSON.stringify({
      version: 1,
      servers: [
        {
          name: "grafana",
          transport: { type: "stdio", command: "uvx", args: ["mcp-grafana"] },
          scope: "project",
          targets: ["claude"],
        },
      ],
    });
    expect(parseMcpRegistry(raw, ".ai/mcp.json").servers[0]!.transport.type).toBe("stdio");
  });

  it("rejects a literal-looking secret in env", () => {
    const raw = JSON.stringify({
      version: 1,
      servers: [
        {
          name: "x",
          transport: { type: "http", url: "https://e/x" },
          scope: "project",
          targets: ["claude"],
          env: { TOKEN: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
        },
      ],
    });
    expect(() => parseMcpRegistry(raw, ".ai/mcp.json")).toThrow(/literal secret/);
  });

  it("rejects an unknown target client", () => {
    const raw = JSON.stringify({
      version: 1,
      servers: [
        {
          name: "x",
          transport: { type: "http", url: "https://e/x" },
          scope: "project",
          targets: ["notaclient"],
        },
      ],
    });
    expect(() => parseMcpRegistry(raw, ".ai/mcp.json")).toThrow(/unknown target/);
  });

  it("rejects a duplicate server name", () => {
    const raw = JSON.stringify({
      version: 1,
      servers: [
        { name: "dup", transport: { type: "http", url: "https://e/x" }, scope: "project", targets: ["claude"] },
        { name: "dup", transport: { type: "http", url: "https://e/y" }, scope: "project", targets: ["claude"] },
      ],
    });
    expect(() => parseMcpRegistry(raw, ".ai/mcp.json")).toThrow(/Duplicate MCP server/);
  });

  it("rejects an invalid transport", () => {
    const raw = JSON.stringify({
      version: 1,
      servers: [{ name: "x", transport: { type: "http" }, scope: "project", targets: ["claude"] }],
    });
    expect(() => parseMcpRegistry(raw, ".ai/mcp.json")).toThrow(/invalid transport/);
  });
});

describe("isSecretLiteralValue", () => {
  it("exempts canonical RFC 4122 UUIDs", () => {
    expect(isSecretLiteralValue("550e8400-e29b-41d4-a716-446655440000")).toBe(false);
    expect(isSecretLiteralValue("F47AC10B-58CC-4372-A567-0E02B2C3D479")).toBe(false);
  });

  it("exempts multi-word lowercase kebab and snake identifiers", () => {
    expect(isSecretLiteralValue("rg-cake-production-eastus2-microservices-cluster")).toBe(false);
    expect(isSecretLiteralValue("cake_prod_2025_us_east_1_primary_db")).toBe(false);
  });

  it("catches mixed-case high-entropy base64 tokens containing '/'", () => {
    expect(isSecretLiteralValue("aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW/xY2zA")).toBe(true);
  });

  it("exempts ordinary lowercase file and URL paths", () => {
    expect(isSecretLiteralValue("/usr/local/bin/node")).toBe(false);
    expect(isSecretLiteralValue("apps/api/scripts/mcp.sh")).toBe(false);
    expect(isSecretLiteralValue("/usr/local/lib/node_modules/v2/mcp-server-runtime/bin/start")).toBe(false);
    expect(isSecretLiteralValue("apps/api/v2/internal/scripts/run-production-mcp-server.sh")).toBe(false);
  });
});

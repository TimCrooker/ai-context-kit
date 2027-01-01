import fs from "node:fs";

export const AI_CONTEXT_DEFAULT_MAX_BYTES = 65536;
export const AI_CONTEXT_CONFIG_VERSION = 1;
export const AI_CONTEXT_MANIFEST_SCHEMA = "@timothycrooker/ai-context-config/schemas/manifest";
export const AI_CONTEXT_SCOPES_SCHEMA = "@timothycrooker/ai-context-config/schemas/scopes";
export const AI_CONTEXT_MCP_SCHEMA = "@timothycrooker/ai-context-config/schemas/mcp";

function readSchema(relativePath: string): string {
  return fs.readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

export const MANIFEST_SCHEMA_JSON = readSchema("../schemas/manifest.schema.json");
export const SCOPES_SCHEMA_JSON = readSchema("../schemas/scopes.schema.json");
export const MCP_SCHEMA_JSON = readSchema("../schemas/mcp.schema.json");

export const manifestSchema = JSON.parse(MANIFEST_SCHEMA_JSON) as Record<string, unknown>;
export const scopesSchema = JSON.parse(SCOPES_SCHEMA_JSON) as Record<string, unknown>;
export const mcpSchema = JSON.parse(MCP_SCHEMA_JSON) as Record<string, unknown>;

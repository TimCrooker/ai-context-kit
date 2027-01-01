import fs from "node:fs";
import path from "node:path";
import { ContextError } from "./errors.js";
import { getAdapter } from "./mcp-adapters/index.js";
import { renderCodexMcpTables } from "./mcp-adapters/codex.js";
import {
  CODEX_CONFIG_PATH,
  extractCodexMcpSecretCandidates,
  mergeCodexMcpBlock,
  upsertTopLevelProjectDocMaxBytes,
} from "./codex-config.js";
import type { GeneratedOutput } from "./render.js";
import type { McpRegistry, McpServer, McpClientId, Manifest } from "./types.js";

const NAME_PATTERN = /^[a-z0-9](?:-?[a-z0-9]+)*$/;
const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KNOWN_CLIENTS: McpClientId[] = ["claude", "codex"];
const KNOWN_AUTH = new Set(["oauth", "env", "none"]);

const ENV_REF_GLOBAL = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/g;
const STRONG_SECRET_PATTERN =
  /(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|-----BEGIN(?:\s+[A-Z0-9]+)*\s+PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/;
const LONG_TOKEN_PATTERN = /[A-Za-z0-9+/_=-]{32,}/g;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function shannonEntropy(input: string): number {
  const counts = new Map<string, number>();
  for (const ch of input) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / input.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isLowercaseMultiWordIdentifier(token: string): boolean {
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+){2,}$/.test(token) &&
    !/^[a-z0-9]+(?:_[a-z0-9]+){2,}$/.test(token)
  ) {
    return false;
  }
  const segments = token.split(/[-_]/);
  const wordSegments = segments.filter((s) => /^[a-z]{2,}$/.test(s));
  const hasSuspiciousBlob = segments.some(
    (s) => s.length >= 16 && /[a-z]/.test(s) && /[0-9]/.test(s),
  );
  return wordSegments.length >= 2 && !hasSuspiciousBlob;
}

function isOrdinaryLowercasePath(token: string): boolean {
  if (!token.includes("/") || token.includes("=") || token.includes("+")) {
    return false;
  }
  // Mixed-case tokens containing `/` (e.g. base64 secrets) are NOT exempted.
  if (!/^[a-z0-9_/-]+$/.test(token)) {
    return false;
  }
  const segments = token.split("/").filter(Boolean);
  if (segments.length < 2) {
    return false;
  }
  const hasRandomBlobSegment = segments.some(
    (s) => s.length >= 24 && /^[a-z0-9]+$/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s),
  );
  return !hasRandomBlobSegment;
}

function hasHighEntropyToken(value: string): boolean {
  for (const match of value.matchAll(LONG_TOKEN_PATTERN)) {
    const token = match[0];
    if (UUID_PATTERN.test(token)) {
      continue;
    }
    if (isOrdinaryLowercasePath(token)) {
      continue;
    }
    if (
      /^[A-Z0-9_]+$/.test(token) ||
      /^[a-z-]+$/.test(token) ||
      isLowercaseMultiWordIdentifier(token)
    ) {
      continue;
    }
    const classes =
      Number(/[a-z]/.test(token)) +
      Number(/[A-Z]/.test(token)) +
      Number(/[0-9]/.test(token));
    if (classes >= 2 && shannonEntropy(token) >= 3.4) {
      return true;
    }
  }
  return false;
}

/**
 * Inspect a literal secret-bearing value (env value, header value, query value).
 * Strips `${VAR}` placeholder references first; never inspects keys, paths, or commands.
 */
export function isSecretLiteralValue(value: string): boolean {
  const stripped = value.replace(ENV_REF_GLOBAL, "").trim();
  if (!stripped) return false;
  if (STRONG_SECRET_PATTERN.test(stripped)) return true;
  return hasHighEntropyToken(stripped);
}

/**
 * Inspect a URL for embedded credentials (userinfo) or secret-looking query values.
 * Hostnames and URL paths are never flagged.
 */
export function hasUrlSecretLiteral(rawUrl: string): boolean {
  const strippedForParse = rawUrl.replace(ENV_REF_GLOBAL, "PLACEHOLDER");
  let parsed: URL;
  try {
    parsed = new URL(strippedForParse);
  } catch {
    return false;
  }

  // Embedded password in URL userinfo (https://user:secret@host) unless placeholder
  if (parsed.password && parsed.password !== "PLACEHOLDER") {
    return true;
  }
  if (parsed.username && parsed.username !== "PLACEHOLDER" && isSecretLiteralValue(parsed.username)) {
    return true;
  }

  // Query parameter values
  for (const [, val] of parsed.searchParams.entries()) {
    if (val === "PLACEHOLDER") continue;
    if (isSecretLiteralValue(val)) {
      return true;
    }
  }

  return false;
}

export function parseMcpRegistry(raw: string, sourcePath: string): McpRegistry {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new ContextError(
      "AICTX_MCP_REGISTRY_INVALID",
      `Invalid JSON in ${sourcePath}: ${String(e)}`,
    );
  }

  const reg = json as McpRegistry;
  if (reg?.version !== 1 || !Array.isArray(reg.servers)) {
    throw new ContextError(
      "AICTX_MCP_REGISTRY_INVALID",
      `${sourcePath} must have version:1 and a servers[] array`,
    );
  }

  const seen = new Set<string>();
  for (const server of reg.servers) {
    validateServer(server, sourcePath, seen);
  }
  return reg;
}

function validateEnvVarName(value: unknown, context: string): void {
  if (typeof value !== "string" || !ENV_VAR_NAME_PATTERN.test(value)) {
    throw new ContextError(
      "AICTX_MCP_ENV_INVALID",
      `${context} must be a valid environment variable name (got ${JSON.stringify(value)})`,
    );
  }
}

function validateServer(s: McpServer, src: string, seen: Set<string>): void {
  if (!s || typeof s !== "object") {
    throw new ContextError("AICTX_MCP_REGISTRY_INVALID", `MCP server entry must be an object in ${src}`);
  }
  if (!s.name || typeof s.name !== "string" || !NAME_PATTERN.test(s.name)) {
    throw new ContextError(
      "AICTX_MCP_NAME_INVALID",
      `Invalid MCP server name '${s.name}' in ${src} (must be [a-z0-9-], no leading/trailing/consecutive hyphens)`,
    );
  }
  if (seen.has(s.name)) {
    throw new ContextError(
      "AICTX_MCP_NAME_DUPLICATE",
      `Duplicate MCP server '${s.name}' in ${src}`,
    );
  }
  seen.add(s.name);

  if (s.scope !== "project" && s.scope !== "user") {
    throw new ContextError(
      "AICTX_MCP_SCOPE_INVALID",
      `MCP server '${s.name}' scope must be 'project' or 'user' (${src})`,
    );
  }

  if (!Array.isArray(s.targets) || s.targets.length === 0) {
    throw new ContextError(
      "AICTX_MCP_TARGET_UNKNOWN",
      `MCP server '${s.name}' must list at least one target client (${src})`,
    );
  }
  for (const t of s.targets) {
    if (!KNOWN_CLIENTS.includes(t)) {
      throw new ContextError(
        "AICTX_MCP_TARGET_UNKNOWN",
        `MCP server '${s.name}' has unknown target '${t}' in ${src} (known: ${KNOWN_CLIENTS.join(", ")})`,
      );
    }
  }

  if (s.auth !== undefined && !KNOWN_AUTH.has(s.auth)) {
    throw new ContextError(
      "AICTX_MCP_REGISTRY_INVALID",
      `MCP server '${s.name}' auth must be 'oauth', 'env', or 'none' (${src})`,
    );
  }

  const t = s.transport;
  const validHttp =
    !!t &&
    (t.type === "http" || t.type === "sse") &&
    typeof (t as { url?: unknown }).url === "string" &&
    (t as { url: string }).url.trim().length > 0;
  const validStdio =
    !!t &&
    t.type === "stdio" &&
    typeof (t as { command?: unknown }).command === "string" &&
    (t as { command: string }).command.trim().length > 0;
  if (!validHttp && !validStdio) {
    throw new ContextError(
      "AICTX_MCP_TRANSPORT_INVALID",
      `MCP server '${s.name}' has an invalid transport in ${src} (need http/sse{url} or stdio{command})`,
    );
  }

  if (t.type === "stdio") {
    if (t.args !== undefined && (!Array.isArray(t.args) || !t.args.every((a) => typeof a === "string"))) {
      throw new ContextError(
        "AICTX_MCP_TRANSPORT_INVALID",
        `MCP server '${s.name}' transport.args must be a string array (${src})`,
      );
    }
    if (t.cwd !== undefined && (typeof t.cwd !== "string" || t.cwd.trim().length === 0)) {
      throw new ContextError(
        "AICTX_MCP_TRANSPORT_INVALID",
        `MCP server '${s.name}' transport.cwd must be a non-empty string (${src})`,
      );
    }
  } else {
    if (hasUrlSecretLiteral(t.url)) {
      throw new ContextError(
        "AICTX_MCP_SECRET_LITERAL",
        `MCP server '${s.name}' transport.url appears to contain a literal secret or credentials; use bearerTokenEnvVar or envHeaders instead (${src})`,
      );
    }
    if (t.headers !== undefined) {
      if (!t.headers || typeof t.headers !== "object" || Array.isArray(t.headers)) {
        throw new ContextError(
          "AICTX_MCP_TRANSPORT_INVALID",
          `MCP server '${s.name}' transport.headers must be an object (${src})`,
        );
      }
      for (const [hk, hv] of Object.entries(t.headers)) {
        if (typeof hv !== "string") {
          throw new ContextError(
            "AICTX_MCP_TRANSPORT_INVALID",
            `MCP server '${s.name}' header '${hk}' must be a string (${src})`,
          );
        }
        if (isSecretLiteralValue(hv)) {
          throw new ContextError(
            "AICTX_MCP_SECRET_LITERAL",
            `MCP server '${s.name}' header '${hk}' looks like a literal secret; use envHeaders or bearerTokenEnvVar instead (${src})`,
          );
        }
      }
    }
    if (t.envHeaders !== undefined) {
      if (!t.envHeaders || typeof t.envHeaders !== "object" || Array.isArray(t.envHeaders)) {
        throw new ContextError(
          "AICTX_MCP_TRANSPORT_INVALID",
          `MCP server '${s.name}' transport.envHeaders must be an object (${src})`,
        );
      }
      for (const [hk, envName] of Object.entries(t.envHeaders)) {
        validateEnvVarName(
          envName,
          `MCP server '${s.name}' envHeaders['${hk}'] in ${src}`,
        );
      }
    }
    if (t.bearerTokenEnvVar !== undefined) {
      validateEnvVarName(
        t.bearerTokenEnvVar,
        `MCP server '${s.name}' bearerTokenEnvVar in ${src}`,
      );
    }
  }

  if (s.env !== undefined) {
    if (!s.env || typeof s.env !== "object" || Array.isArray(s.env)) {
      throw new ContextError(
        "AICTX_MCP_ENV_INVALID",
        `MCP server '${s.name}' env must be an object in ${src}`,
      );
    }
    for (const [key, value] of Object.entries(s.env)) {
      if (typeof value !== "string") {
        throw new ContextError(
          "AICTX_MCP_ENV_INVALID",
          `MCP server '${s.name}' env '${key}' must be a string in ${src}`,
        );
      }
      if (isSecretLiteralValue(value)) {
        throw new ContextError(
          "AICTX_MCP_SECRET_LITERAL",
          `MCP server '${s.name}' env '${key}' looks like a literal secret; use a \${VAR} reference instead (${src})`,
        );
      }
    }
  }

  if (s.envVars !== undefined) {
    if (!Array.isArray(s.envVars)) {
      throw new ContextError(
        "AICTX_MCP_ENV_INVALID",
        `MCP server '${s.name}' envVars must be an array in ${src}`,
      );
    }
    for (const envName of s.envVars) {
      validateEnvVarName(envName, `MCP server '${s.name}' envVars entry in ${src}`);
    }
  }

  if (s.codex !== undefined) {
    if (!s.codex || typeof s.codex !== "object" || Array.isArray(s.codex)) {
      throw new ContextError(
        "AICTX_MCP_REGISTRY_INVALID",
        `MCP server '${s.name}' codex options must be an object in ${src}`,
      );
    }
    const c = s.codex;
    if (c.approvalMode !== undefined && (typeof c.approvalMode !== "string" || !c.approvalMode.trim())) {
      throw new ContextError(
        "AICTX_MCP_REGISTRY_INVALID",
        `MCP server '${s.name}' codex.approvalMode must be a non-empty string (${src})`,
      );
    }
    for (const arrField of ["enabledTools", "disabledTools"] as const) {
      const val = c[arrField];
      if (val !== undefined && (!Array.isArray(val) || !val.every((x) => typeof x === "string" && x.length > 0))) {
        throw new ContextError(
          "AICTX_MCP_REGISTRY_INVALID",
          `MCP server '${s.name}' codex.${arrField} must be an array of non-empty strings (${src})`,
        );
      }
    }
    for (const numField of ["startupTimeoutSec", "toolTimeoutSec"] as const) {
      const val = c[numField];
      if (val !== undefined && (typeof val !== "number" || !Number.isFinite(val) || val <= 0)) {
        throw new ContextError(
          "AICTX_MCP_REGISTRY_INVALID",
          `MCP server '${s.name}' codex.${numField} must be a positive number (${src})`,
        );
      }
    }
    for (const boolField of ["enabled", "required"] as const) {
      const val = c[boolField];
      if (val !== undefined && typeof val !== "boolean") {
        throw new ContextError(
          "AICTX_MCP_REGISTRY_INVALID",
          `MCP server '${s.name}' codex.${boolField} must be a boolean (${src})`,
        );
      }
    }
  }
}

export function loadMcpRegistry(cwd: string, manifest: Manifest): McpRegistry | null {
  if (!manifest.mcp) return null;
  const abs = path.isAbsolute(manifest.mcp.registry)
    ? manifest.mcp.registry
    : path.join(cwd, manifest.mcp.registry);
  if (!fs.existsSync(abs)) {
    throw new ContextError(
      "AICTX_MCP_REGISTRY_MISSING",
      `MCP registry file not found: ${manifest.mcp.registry}`,
    );
  }
  return parseMcpRegistry(fs.readFileSync(abs, "utf8"), manifest.mcp.registry);
}

export interface PlanMcpOptions {
  /** Repo-root-relative default cwd for Codex stdio MCP servers when transport.cwd is omitted. */
  defaultStdioCwd?: string;
  /** When set, also upsert top-level project_doc_max_bytes in .codex/config.toml. */
  projectDocMaxBytes?: number;
}

/**
 * Render the registry into per-client content outputs (same shape as the context
 * generator, so they flow through the existing writeOutputs path). Only
 * project-scope servers are emitted into repo files; user-scope servers are
 * installed per-machine via `ai-context mcp install --user`.
 */
export function planMcpOutputs(
  cwd: string,
  reg: McpRegistry,
  clients: McpClientId[],
  options?: PlanMcpOptions,
): GeneratedOutput[] {
  const outputs: GeneratedOutput[] = [];
  for (const client of clients) {
    const adapter = getAdapter(client);
    const servers = reg.servers.filter(
      (s) => s.scope === "project" && s.targets.includes(client),
    );
    const outPath = adapter.projectOutputPath();

    if (client === "codex") {
      const abs = path.join(cwd, CODEX_CONFIG_PATH);
      const existing = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
      const body = renderCodexMcpTables(servers, {
        defaultStdioCwd: options?.defaultStdioCwd,
      });
      let merged = mergeCodexMcpBlock(
        existing,
        body,
        servers.map((s) => s.name),
        { defaultMaxBytes: options?.projectDocMaxBytes },
      );
      if (options?.projectDocMaxBytes !== undefined) {
        merged = upsertTopLevelProjectDocMaxBytes(merged, options.projectDocMaxBytes);
      }
      outputs.push({ path: outPath, content: merged, source: `mcp:${client}` });
      continue;
    }

    outputs.push({
      path: outPath,
      content: adapter.render(servers, { defaultStdioCwd: options?.defaultStdioCwd }),
      source: `mcp:${client}`,
    });
  }
  return outputs;
}

/**
 * Structured secret leak scanner for generated MCP client files (.mcp.json and .codex/config.toml).
 * Inspects ONLY literal env values, header values, and URL credentials/query values —
 * never env var names, ${VAR} references, commands, args paths, or URL paths.
 */
export function scanGeneratedMcpSecrets(filePath: string, content: string): string[] {
  const leaks: string[] = [];

  if (filePath.endsWith(".json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return leaks;
    }
    const mcpServers = (parsed as { mcpServers?: Record<string, unknown> })?.mcpServers;
    if (!mcpServers || typeof mcpServers !== "object") return leaks;

    for (const [serverName, rawServer] of Object.entries(mcpServers)) {
      if (!rawServer || typeof rawServer !== "object") continue;
      const srv = rawServer as {
        url?: unknown;
        env?: Record<string, unknown>;
        headers?: Record<string, unknown>;
      };
      if (typeof srv.url === "string" && hasUrlSecretLiteral(srv.url)) {
        leaks.push(`${filePath} (${serverName}.url)`);
      }
      if (srv.env && typeof srv.env === "object") {
        for (const [key, val] of Object.entries(srv.env)) {
          if (typeof val === "string" && isSecretLiteralValue(val)) {
            leaks.push(`${filePath} (${serverName}.env.${key})`);
          }
        }
      }
      if (srv.headers && typeof srv.headers === "object") {
        for (const [key, val] of Object.entries(srv.headers)) {
          if (typeof val === "string" && isSecretLiteralValue(val)) {
            leaks.push(`${filePath} (${serverName}.headers.${key})`);
          }
        }
      }
    }
    return leaks;
  }

  if (filePath.endsWith(".toml")) {
    let candidates: ReturnType<typeof extractCodexMcpSecretCandidates>;
    try {
      candidates = extractCodexMcpSecretCandidates(content);
    } catch {
      return leaks;
    }
    for (const c of candidates) {
      const leaked = c.isUrl ? hasUrlSecretLiteral(c.value) : isSecretLiteralValue(c.value);
      if (leaked) {
        leaks.push(`${filePath} (mcp_servers.${c.server}.${c.field})`);
      }
    }
  }

  return leaks;
}

/**
 * Resolve a server's backing skill: an explicit `skill` (validated to exist) or,
 * by convention, a co-named skill. Returns undefined when there is no backing.
 */
export function resolveSkillLink(
  s: McpServer,
  skillExists: (name: string) => boolean,
): string | undefined {
  if (s.skill) {
    if (!skillExists(s.skill)) {
      throw new ContextError(
        "AICTX_MCP_SKILL_MISSING",
        `MCP server '${s.name}' references missing skill '${s.skill}'`,
      );
    }
    return s.skill;
  }
  return skillExists(s.name) ? s.name : undefined;
}

/** Render the "Available MCP servers" catalog block for context:true servers. */
export function renderMcpCatalog(
  servers: McpServer[],
  skillExists: (name: string) => boolean,
): string {
  const listed = servers.filter((s) => s.context);
  if (listed.length === 0) return "";
  const lines = [...listed]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => {
      const skill = resolveSkillLink(s, skillExists);
      const where =
        s.scope === "user" ? "user-scoped (run `/mcp` to authenticate)" : "project";
      const how = skill ? ` — see the \`${skill}\` skill for usage` : "";
      return `- **${s.name}** (${where})${how}`;
    });
  return `## Available MCP servers\n\n${lines.join("\n")}\n`;
}

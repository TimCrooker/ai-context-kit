import fs from "node:fs";
import path from "node:path";
import { exists, readUtf8 } from "./io.js";
import { ContextError } from "./errors.js";
import { parseFrontMatter } from "./front-matter.js";
import { rel, toPosix } from "./path-utils.js";
import type {
  BudgetsManifestBlock,
  CodexManifestBlock,
  ContextModule,
  DoctorManifestBlock,
  DoctorRulesConfig,
  HeadersManifestBlock,
  Manifest,
  McpClientId,
  McpManifestBlock,
  ScopeDefinition,
  ScopeManifest,
  SkillsManifestBlock,
} from "./types.js";

const DEFAULT_MANIFEST_PATH = ".ai/context/manifest.json";
const KNOWN_MCP_CLIENTS = new Set<McpClientId>(["claude", "codex"]);

function parseJsonFile<T>(filePath: string): T {
  try {
    return JSON.parse(readUtf8(filePath)) as T;
  } catch (error) {
    throw new ContextError("AICTX_CONFIG_INVALID", `Invalid JSON in ${toPosix(filePath)}`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown, msg: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ContextError("AICTX_CONFIG_INVALID", msg);
  }
  return value.trim();
}

function asPositiveInt(value: unknown, msg: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ContextError("AICTX_CONFIG_INVALID", msg);
  }
  return value;
}

function asBoolean(value: unknown, msg: string): boolean {
  if (typeof value !== "boolean") {
    throw new ContextError("AICTX_CONFIG_INVALID", msg);
  }
  return value;
}

function asStringArray(value: unknown, msg: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ContextError("AICTX_CONFIG_INVALID", msg);
  }
  return value.map((item) => asString(item, msg));
}

export function resolveManifestPath(cwd: string, manifestPath?: string): string {
  return path.join(cwd, manifestPath ?? DEFAULT_MANIFEST_PATH);
}

function parseSkillsBlock(raw: unknown, resolved: string): SkillsManifestBlock | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new ContextError("AICTX_CONFIG_INVALID", `manifest.skills must be an object (${resolved})`);
  }
  if (typeof raw.source !== "string" || raw.source.length === 0) {
    throw new ContextError("AICTX_CONFIG_INVALID", `manifest.skills.source is required (${resolved})`);
  }
  if (!Array.isArray(raw.mirrors) || raw.mirrors.length === 0) {
    throw new ContextError(
      "AICTX_CONFIG_INVALID",
      `manifest.skills.mirrors must be a non-empty array — at least one mirror path required (${resolved})`,
    );
  }
  for (const mirror of raw.mirrors) {
    if (typeof mirror !== "string" || mirror.length === 0) {
      throw new ContextError(
        "AICTX_CONFIG_INVALID",
        `manifest.skills.mirrors entries must be non-empty strings (${resolved})`,
      );
    }
  }
  if (raw.metaSkill !== undefined && typeof raw.metaSkill !== "boolean") {
    throw new ContextError(
      "AICTX_CONFIG_INVALID",
      `manifest.skills.metaSkill must be a boolean when present (got ${typeof raw.metaSkill}: ${JSON.stringify(raw.metaSkill)}) (${resolved})`,
    );
  }
  return {
    source: raw.source,
    mirrors: raw.mirrors as string[],
    metaSkill: raw.metaSkill === undefined ? true : raw.metaSkill,
  };
}

function parseMcpBlock(raw: unknown, resolved: string): McpManifestBlock | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new ContextError("AICTX_CONFIG_INVALID", `manifest.mcp must be an object (${resolved})`);
  }
  const registry = asString(raw.registry, `manifest.mcp.registry must be a non-empty string (${resolved})`);
  if (!Array.isArray(raw.clients) || raw.clients.length === 0) {
    throw new ContextError(
      "AICTX_CONFIG_INVALID",
      `manifest.mcp.clients must be a non-empty array (${resolved})`,
    );
  }
  const clients: McpClientId[] = [];
  for (const client of raw.clients) {
    if (typeof client !== "string" || !KNOWN_MCP_CLIENTS.has(client as McpClientId)) {
      throw new ContextError(
        "AICTX_CONFIG_INVALID",
        `manifest.mcp.clients contains unknown client '${String(client)}' (${resolved}); known: claude, codex`,
      );
    }
    clients.push(client as McpClientId);
  }
  return { registry, clients };
}

function parseCodexBlock(raw: unknown, resolved: string): CodexManifestBlock | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new ContextError("AICTX_CONFIG_INVALID", `manifest.codex must be an object (${resolved})`);
  }
  const out: CodexManifestBlock = {};
  if (raw.projectDocMaxBytes !== undefined) {
    if (raw.projectDocMaxBytes === "auto") {
      out.projectDocMaxBytes = "auto";
    } else {
      out.projectDocMaxBytes = asPositiveInt(
        raw.projectDocMaxBytes,
        `manifest.codex.projectDocMaxBytes must be "auto" or a positive integer (${resolved})`,
      );
    }
  }
  if (raw.defaultStdioCwd !== undefined) {
    out.defaultStdioCwd = asString(
      raw.defaultStdioCwd,
      `manifest.codex.defaultStdioCwd must be a non-empty string (${resolved})`,
    );
  }
  return out;
}

function parseHeadersBlock(raw: unknown, resolved: string): HeadersManifestBlock | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new ContextError("AICTX_CONFIG_INVALID", `manifest.headers must be an object (${resolved})`);
  }
  const out: HeadersManifestBlock = {};
  if (raw.kitNotice !== undefined) {
    if (raw.kitNotice !== "full" && raw.kitNotice !== "compact" && raw.kitNotice !== false) {
      throw new ContextError(
        "AICTX_CONFIG_INVALID",
        `manifest.headers.kitNotice must be "full", "compact", or false (${resolved})`,
      );
    }
    out.kitNotice = raw.kitNotice;
  }
  if (raw.claudeNotes !== undefined) {
    out.claudeNotes = asBoolean(
      raw.claudeNotes,
      `manifest.headers.claudeNotes must be a boolean (${resolved})`,
    );
  }
  if (raw.scopedIntro !== undefined) {
    out.scopedIntro = asBoolean(
      raw.scopedIntro,
      `manifest.headers.scopedIntro must be a boolean (${resolved})`,
    );
  }
  if (raw.buildCommand !== undefined) {
    out.buildCommand = asString(
      raw.buildCommand,
      `manifest.headers.buildCommand must be a non-empty string (${resolved})`,
    );
  }
  return out;
}

function parseDoctorBlock(raw: unknown, resolved: string): DoctorManifestBlock | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new ContextError("AICTX_CONFIG_INVALID", `manifest.doctor must be an object (${resolved})`);
  }
  const out: DoctorManifestBlock = {};
  if (raw.rules !== undefined) {
    if (!isPlainObject(raw.rules)) {
      throw new ContextError(
        "AICTX_CONFIG_INVALID",
        `manifest.doctor.rules must be an object (${resolved})`,
      );
    }
    const rules: DoctorRulesConfig = {};
    for (const boolKey of [
      "requireGotchas",
      "requireVerification",
      "placeholders",
      "brokenLinks",
      "orphanedSources",
      "skillBudgets",
    ] as const) {
      if (raw.rules[boolKey] !== undefined) {
        rules[boolKey] = asBoolean(
          raw.rules[boolKey],
          `manifest.doctor.rules.${boolKey} must be a boolean (${resolved})`,
        );
      }
    }
    for (const limitKey of ["minLines", "maxRootModuleLines"] as const) {
      const val = raw.rules[limitKey];
      if (val !== undefined) {
        rules[limitKey] =
          val === false
            ? false
            : asPositiveInt(
                val,
                `manifest.doctor.rules.${limitKey} must be a positive integer or false (${resolved})`,
              );
      }
    }
    out.rules = rules;
  }

  if (raw.ignorePaths !== undefined) {
    if (!Array.isArray(raw.ignorePaths)) {
      throw new ContextError(
        "AICTX_CONFIG_INVALID",
        `manifest.doctor.ignorePaths must be an array of strings (${resolved})`,
      );
    }
    out.ignorePaths = raw.ignorePaths.map((p) =>
      asString(p, `manifest.doctor.ignorePaths entries must be non-empty strings (${resolved})`),
    );
  }

  if (raw.maxSkillLines !== undefined) {
    out.maxSkillLines = asPositiveInt(
      raw.maxSkillLines,
      `manifest.doctor.maxSkillLines must be a positive integer (${resolved})`,
    );
  }

  if (raw.budgetWarnPercent !== undefined) {
    if (
      typeof raw.budgetWarnPercent !== "number" ||
      !Number.isFinite(raw.budgetWarnPercent) ||
      raw.budgetWarnPercent <= 0 ||
      raw.budgetWarnPercent > 100
    ) {
      throw new ContextError(
        "AICTX_CONFIG_INVALID",
        `manifest.doctor.budgetWarnPercent must be a number in (0, 100] (${resolved})`,
      );
    }
    out.budgetWarnPercent = raw.budgetWarnPercent;
  }

  return out;
}

function parseBudgetsBlock(raw: unknown, resolved: string): BudgetsManifestBlock | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new ContextError("AICTX_CONFIG_INVALID", `manifest.budgets must be an object (${resolved})`);
  }
  const out: BudgetsManifestBlock = {};
  for (const key of [
    "rootDocMaxBytes",
    "scopedDocMaxBytes",
    "scopedChainMaxBytes",
    "skillFrontmatterMaxBytes",
  ] as const) {
    if (raw[key] !== undefined) {
      out[key] = asPositiveInt(
        raw[key],
        `manifest.budgets.${key} must be a positive integer (${resolved})`,
      );
    }
  }
  return out;
}

export function loadManifest(cwd: string, manifestPath?: string): Manifest {
  const resolved = resolveManifestPath(cwd, manifestPath);
  if (!exists(resolved)) {
    throw new ContextError("AICTX_CONFIG_MISSING", `Missing manifest: ${rel(cwd, resolved)}`);
  }

  const parsed = parseJsonFile<Manifest>(resolved);
  if (parsed.version !== 1) {
    throw new ContextError("AICTX_CONFIG_INVALID", "Manifest version must be 1");
  }
  asString(parsed.modulesDir, "Manifest modulesDir must be a non-empty string");
  asString(parsed.scopesFile, "Manifest scopesFile must be a non-empty string");

  if (!parsed.targets || typeof parsed.targets !== "object" || Array.isArray(parsed.targets)) {
    throw new ContextError("AICTX_CONFIG_INVALID", "Manifest targets must be an object");
  }

  const targets = Object.entries(parsed.targets);
  if (!targets.find(([name]) => name === "root")) {
    throw new ContextError("AICTX_CONFIG_INVALID", "Manifest targets must define root");
  }

  for (const [name, outputPath] of targets) {
    asString(name, "Manifest target key must be non-empty");
    asString(outputPath, `Manifest target output must be non-empty (${name})`);
  }

  let claudeOutput: string | null | false | undefined = parsed.claudeOutput;
  if (claudeOutput !== undefined && claudeOutput !== null && claudeOutput !== false) {
    claudeOutput = asString(
      claudeOutput,
      "Manifest claudeOutput must be a non-empty string, null, or false when provided",
    );
  }

  const rawObj = parsed as unknown as Record<string, unknown>;
  const skills = parseSkillsBlock(rawObj.skills, resolved);
  const mcp = parseMcpBlock(rawObj.mcp, resolved);
  const codex = parseCodexBlock(rawObj.codex, resolved);
  const headers = parseHeadersBlock(rawObj.headers, resolved);
  const doctor = parseDoctorBlock(rawObj.doctor, resolved);
  const budgets = parseBudgetsBlock(rawObj.budgets, resolved);

  return {
    ...parsed,
    claudeOutput,
    skills,
    mcp,
    codex,
    headers,
    doctor,
    budgets,
  };
}

function validateScope(scope: ScopeDefinition, index: number): ScopeDefinition {
  const id = asString(scope.id, `Scope at index ${index} missing non-empty id`);
  const out: ScopeDefinition = { ...scope, id };

  const arrayKeys = [
    "includes",
    "codexIncludes",
    "claudeIncludes",
    "codexAgents",
    "claudeMemories",
    "claudePaths",
  ] as const;

  for (const key of arrayKeys) {
    if (scope[key] !== undefined) {
      const normalized = asStringArray(
        scope[key],
        `Scope '${id}' key '${key}' must be a non-empty string array`,
      );
      switch (key) {
        case "includes":
          out.includes = normalized;
          break;
        case "codexIncludes":
          out.codexIncludes = normalized;
          break;
        case "claudeIncludes":
          out.claudeIncludes = normalized;
          break;
        case "codexAgents":
          out.codexAgents = normalized;
          break;
        case "claudeMemories":
          out.claudeMemories = normalized;
          break;
        case "claudePaths":
          out.claudePaths = normalized;
          break;
      }
    }
  }

  if (scope.codexTarget !== undefined) {
    out.codexTarget = asString(scope.codexTarget, `Scope '${id}' codexTarget must be non-empty`);
  }

  if (scope.claudeRuleFile !== undefined) {
    out.claudeRuleFile = asString(
      scope.claudeRuleFile,
      `Scope '${id}' claudeRuleFile must be non-empty`,
    );
  }

  if (scope.parity !== undefined && typeof scope.parity !== "boolean") {
    throw new ContextError("AICTX_CONFIG_INVALID", `Scope '${id}' parity must be boolean`);
  }

  if (scope.reason !== undefined) {
    out.reason = asString(scope.reason, `Scope '${id}' reason must be non-empty when provided`);
  }

  return out;
}

export function loadScopeManifest(cwd: string, manifest: Manifest): ScopeManifest {
  const resolved = path.join(cwd, manifest.scopesFile);
  if (!exists(resolved)) {
    throw new ContextError(
      "AICTX_CONFIG_MISSING",
      `Missing scope manifest: ${rel(cwd, resolved)}`,
    );
  }

  const parsed = parseJsonFile<ScopeManifest>(resolved);
  if (parsed.version !== 1) {
    throw new ContextError("AICTX_CONFIG_INVALID", "Scope manifest version must be 1");
  }
  if (!Array.isArray(parsed.scopes)) {
    throw new ContextError("AICTX_CONFIG_INVALID", "Scope manifest scopes must be an array");
  }
  if (parsed.claudeRulesDir !== undefined && typeof parsed.claudeRulesDir !== "string") {
    throw new ContextError(
      "AICTX_CONFIG_INVALID",
      "Scope manifest claudeRulesDir must be a non-empty string when provided",
    );
  }
  if (parsed.claudeRulesDir !== undefined && parsed.claudeRulesDir.trim().length === 0) {
    throw new ContextError(
      "AICTX_CONFIG_INVALID",
      "Scope manifest claudeRulesDir must be a non-empty string when provided",
    );
  }

  const ids = new Set<string>();
  const scopes = parsed.scopes.map((scope, index) => {
    const normalized = validateScope(scope, index);
    if (ids.has(normalized.id)) {
      throw new ContextError("AICTX_CONFIG_INVALID", `Duplicate scope id '${normalized.id}'`);
    }
    ids.add(normalized.id);
    return normalized;
  });

  return {
    version: 1,
    claudeRulesDir: parsed.claudeRulesDir,
    scopes,
  };
}

function asTargets(value: unknown, sourcePath: string): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string")) {
    return value as string[];
  }
  throw new ContextError(
    "AICTX_CONFIG_INVALID",
    `Module '${sourcePath}' must define targets as string or string[]`,
  );
}

export function loadModules(cwd: string, manifest: Manifest): ContextModule[] {
  const modulesDir = path.join(cwd, manifest.modulesDir);
  if (!exists(modulesDir)) {
    throw new ContextError(
      "AICTX_CONFIG_MISSING",
      `Missing modules directory: ${rel(cwd, modulesDir)}`,
    );
  }

  const targetNames = new Set(Object.keys(manifest.targets));
  const files = fs
    .readdirSync(modulesDir)
    .filter((file) => file.endsWith(".md"))
    .sort((a, b) => a.localeCompare(b));

  const modules: ContextModule[] = [];
  const seenIds = new Set<string>();

  for (const file of files) {
    const filePath = path.join(modulesDir, file);
    const raw = readUtf8(filePath);
    const { meta, body } = parseFrontMatter(raw, rel(cwd, filePath));

    const id = asString(meta.id, `Module '${file}' missing non-empty id`);
    if (seenIds.has(id)) {
      throw new ContextError("AICTX_CONFIG_INVALID", `Duplicate module id '${id}'`);
    }
    seenIds.add(id);

    const targets = asTargets(meta.targets, file);
    for (const target of targets) {
      if (!targetNames.has(target)) {
        throw new ContextError(
          "AICTX_CONFIG_INVALID",
          `Module '${file}' references unknown target '${target}'`,
        );
      }
      // Modules compose into the root output only. Scoped outputs are built
      // entirely from scope includes, so a non-root target would be accepted
      // here and then silently dropped at render time.
      if (target !== "root") {
        throw new ContextError(
          "AICTX_CONFIG_INVALID",
          `Module '${file}' targets '${target}', but modules only compose into the root output. ` +
            `Move this content into its own file and add it to the '${target}' scope's includes in the scope manifest.`,
        );
      }
    }

    const orderValue = meta.order;
    let order = 1000;
    if (orderValue !== undefined) {
      if (typeof orderValue !== "number" || !Number.isFinite(orderValue)) {
        throw new ContextError(
          "AICTX_CONFIG_INVALID",
          `Module '${file}' order must be a finite number when provided`,
        );
      }
      order = orderValue;
    }

    modules.push({
      id,
      targets,
      order,
      body,
      sourcePath: rel(cwd, filePath),
    });
  }

  return modules;
}

export function resolveScopeIncludes(scope: ScopeDefinition, kind: "codex" | "claude"): string[] {
  const perKind = kind === "codex" ? scope.codexIncludes : scope.claudeIncludes;
  if (perKind && perKind.length > 0) {
    return perKind;
  }
  return scope.includes ?? [];
}

export function validateScopeWiring(
  cwd: string,
  manifest: Manifest,
  scopeManifest: ScopeManifest,
): { warnings: string[] } {
  const warnings: string[] = [];
  const targetNames = new Set(Object.keys(manifest.targets));
  const seenTargets = new Set<string>();
  const seenOutputs = new Set<string>();

  for (const scope of scopeManifest.scopes) {
    const allIncludes = new Set([
      ...resolveScopeIncludes(scope, "codex"),
      ...resolveScopeIncludes(scope, "claude"),
    ]);

    if (allIncludes.size === 0) {
      throw new ContextError("AICTX_CONFIG_INVALID", `Scope '${scope.id}' has no includes`);
    }

    for (const includePath of allIncludes) {
      const includeAbs = path.join(cwd, includePath);
      if (!exists(includeAbs)) {
        throw new ContextError(
          "AICTX_CONFIG_INVALID",
          `Scope '${scope.id}' include does not exist: ${toPosix(includePath)}`,
        );
      }
    }

    if (scope.codexTarget) {
      if (scope.codexTarget === "root") {
        throw new ContextError(
          "AICTX_CONFIG_INVALID",
          `Scope '${scope.id}' cannot map codexTarget to root`,
        );
      }
      if (!targetNames.has(scope.codexTarget)) {
        throw new ContextError(
          "AICTX_CONFIG_INVALID",
          `Scope '${scope.id}' codexTarget '${scope.codexTarget}' not in manifest targets`,
        );
      }
      if (seenTargets.has(scope.codexTarget)) {
        throw new ContextError(
          "AICTX_CONFIG_INVALID",
          `Duplicate codexTarget mapping for '${scope.codexTarget}'`,
        );
      }
      seenTargets.add(scope.codexTarget);
    }

    for (const codexPath of scope.codexAgents ?? []) {
      const norm = toPosix(codexPath);
      if (seenOutputs.has(norm)) {
        throw new ContextError("AICTX_CONFIG_INVALID", `Duplicate generated output path '${norm}'`);
      }
      seenOutputs.add(norm);
    }

    for (const claudePath of scope.claudeMemories ?? []) {
      const norm = toPosix(claudePath);
      if (seenOutputs.has(norm)) {
        throw new ContextError("AICTX_CONFIG_INVALID", `Duplicate generated output path '${norm}'`);
      }
      seenOutputs.add(norm);
      if (!norm.endsWith("/CLAUDE.md") && norm !== "CLAUDE.md") {
        throw new ContextError(
          "AICTX_CONFIG_INVALID",
          `Scope '${scope.id}' claudeMemories must point to CLAUDE.md files`,
        );
      }
    }

    if (scope.claudeRuleFile) {
      if (!scopeManifest.claudeRulesDir) {
        throw new ContextError(
          "AICTX_CONFIG_INVALID",
          `Scope '${scope.id}' defines claudeRuleFile but scope manifest has no claudeRulesDir`,
        );
      }
      if (!scope.claudePaths || scope.claudePaths.length === 0) {
        throw new ContextError(
          "AICTX_CONFIG_INVALID",
          `Scope '${scope.id}' claudeRuleFile requires claudePaths`,
        );
      }
      const outputPath = toPosix(path.join(scopeManifest.claudeRulesDir, scope.claudeRuleFile));
      if (seenOutputs.has(outputPath)) {
        throw new ContextError(
          "AICTX_CONFIG_INVALID",
          `Duplicate generated output path '${outputPath}'`,
        );
      }
      seenOutputs.add(outputPath);
    }

    if (scope.claudeRuleFile && scope.claudeMemories && scope.claudeMemories.length > 0) {
      throw new ContextError(
        "AICTX_CONFIG_INVALID",
        `Scope '${scope.id}' cannot define both claudeRuleFile and claudeMemories`,
      );
    }

    const parityEnabled = scope.parity !== false;
    if (parityEnabled) {
      const hasClaudeScoped =
        (scope.claudeMemories && scope.claudeMemories.length > 0) || Boolean(scope.claudeRuleFile);
      const hasCodexScoped = Boolean(scope.codexAgents && scope.codexAgents.length > 0);
      if (hasClaudeScoped && !hasCodexScoped) {
        throw new ContextError(
          "AICTX_CONFIG_INVALID",
          `Scope '${scope.id}' has Claude scoped output but no codexAgents. Set parity=false with reason to bypass.`,
        );
      }
      if (hasCodexScoped && !hasClaudeScoped) {
        warnings.push(
          `Scope '${scope.id}' has codexAgents without Claude scoped output. If intentional, set parity=false with reason.`,
        );
      }
    }
  }

  for (const [target, outputPath] of Object.entries(manifest.targets)) {
    if (target === "root") {
      continue;
    }
    const norm = toPosix(outputPath);
    if (!seenOutputs.has(norm)) {
      throw new ContextError(
        "AICTX_CONFIG_INVALID",
        `Manifest target '${target}' output '${norm}' is not generated by any scope`,
      );
    }
  }

  return { warnings };
}

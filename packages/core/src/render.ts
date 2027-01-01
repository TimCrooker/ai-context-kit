import path from "node:path";
import { readUtf8 } from "./io.js";
import { ensureDotRelative, normalizePosix, rel, toPosix } from "./path-utils.js";
import { ContextError } from "./errors.js";
import type {
  ContextModule,
  Manifest,
  McpRegistry,
  ScopeDefinition,
  ScopeManifest,
  SkillSource,
} from "./types.js";
import { resolveScopeIncludes } from "./config.js";
import { loadMcpRegistry, renderMcpCatalog } from "./mcp.js";
import { CODEX_CONFIG_PATH } from "./codex-config.js";
import { discoverSkills } from "./skills.js";

export interface GeneratedOutput {
  path: string;
  content: string;
  source: string;
}

const DEFAULT_CLAUDE_OUTPUT = "CLAUDE.md";
const DEFAULT_BUILD_COMMAND = "ai-context build";

function normalizeNewlines(input: string): string {
  return input.replace(/\r\n?/g, "\n");
}

function getBuildCommand(manifest?: Manifest): string {
  return manifest?.headers?.buildCommand ?? DEFAULT_BUILD_COMMAND;
}

function getModulesSourceGlob(manifest: Manifest): string {
  return `${toPosix(manifest.modulesDir).replace(/\/+$/, "")}/*.md`;
}

function getScopesSourcePath(manifest: Manifest): string {
  return toPosix(manifest.scopesFile);
}

export function isClaudeRootEnabled(manifest: Manifest): boolean {
  return manifest.claudeOutput !== null && manifest.claudeOutput !== false;
}

export function resolveClaudeRootOutput(manifest: Manifest): string | null {
  if (!isClaudeRootEnabled(manifest)) return null;
  return toPosix(
    typeof manifest.claudeOutput === "string"
      ? manifest.claudeOutput
      : DEFAULT_CLAUDE_OUTPUT,
  );
}

function withGeneratedHeader(
  source: string,
  body: string,
  buildCommand = DEFAULT_BUILD_COMMAND,
): string {
  const header = [
    "<!--",
    "  GENERATED FILE: Do not edit directly.",
    `  Source: ${source}`,
    `  Build: ${buildCommand}`,
    "-->",
    "",
  ].join("\n");
  return `${header}${normalizeNewlines(body).trim()}\n`;
}

function tidySpacing(input: string): string {
  return input.replace(/\n{3,}/g, "\n\n").trim();
}

function rewriteInlineDocRefs(body: string, includePath: string): string {
  const includeDir = path.posix.dirname(toPosix(includePath));
  const fenceRegex = /```[\s\S]*?```/g;
  let last = 0;
  let out = "";

  function rewriteChunk(chunk: string): string {
    return chunk.replace(/`((?:\.\.?\/)[^`\n]*?\.md)`/g, (match, relativePath) => {
      const resolved = path.posix.normalize(path.posix.join(includeDir, relativePath));
      if (resolved.startsWith("../")) {
        return match;
      }
      return `\`./${resolved}\``;
    });
  }

  for (const m of body.matchAll(fenceRegex)) {
    const idx = m.index ?? 0;
    out += rewriteChunk(body.slice(last, idx));
    out += m[0];
    last = idx + m[0].length;
  }
  out += rewriteChunk(body.slice(last));

  return out;
}

/**
 * Demote ATX headings inside a markdown fragment so they nest cleanly below `parentLevel`
 * (e.g. under an H2 section, H1 -> H3 and H2 -> H4), ignoring fenced code blocks.
 */
function demoteHeadingsForSection(markdown: string, parentLevel: number): string {
  const lines = normalizeNewlines(markdown).split("\n");
  let minLevel = Infinity;
  let activeFence: string | null = null;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (activeFence === null) activeFence = marker;
      else if (activeFence === marker) activeFence = null;
      continue;
    }
    if (activeFence !== null) continue;
    const headingMatch = line.match(/^(#{1,6})(\s+)/);
    if (headingMatch) {
      minLevel = Math.min(minLevel, headingMatch[1]!.length);
    }
  }

  if (!Number.isFinite(minLevel) || minLevel > parentLevel) {
    return markdown;
  }

  const shift = parentLevel + 1 - minLevel;
  activeFence = null;

  return lines
    .map((line) => {
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
      if (fenceMatch) {
        const marker = fenceMatch[1]![0]!;
        if (activeFence === null) activeFence = marker;
        else if (activeFence === marker) activeFence = null;
        return line;
      }
      if (activeFence !== null) return line;
      const headingMatch = line.match(/^(#{1,6})(\s+.*)$/);
      if (!headingMatch) return line;
      const newLevel = Math.min(6, headingMatch[1]!.length + shift);
      return `${"#".repeat(newLevel)}${headingMatch[2]!}`;
    })
    .join("\n");
}

function modulesBody(target: string, modules: ContextModule[]): string {
  return modules
    .filter((module) => module.targets.includes(target))
    .sort((a, b) => (a.order === b.order ? a.id.localeCompare(b.id) : a.order - b.order))
    .map((module) => module.body.trim())
    .join("\n\n")
    .trim();
}

export function buildGeneratedFilesList(
  manifest: Manifest,
  scopeManifest?: ScopeManifest,
): string[] {
  const files: string[] = [];
  const add = (entry: string): void => {
    if (!files.includes(entry)) files.push(entry);
  };

  if (manifest.targets.root) {
    add(toPosix(manifest.targets.root));
  }

  const claudeRoot = resolveClaudeRootOutput(manifest);
  if (claudeRoot) {
    add(claudeRoot);
  }

  const hasClaudeRules =
    Boolean(scopeManifest?.claudeRulesDir) ||
    Boolean(scopeManifest?.scopes.some((s) => Boolean(s.claudeRuleFile)));
  if (hasClaudeRules) {
    const rulesDir = toPosix(scopeManifest?.claudeRulesDir ?? ".claude/rules").replace(
      /\/+$/,
      "",
    );
    add(`${rulesDir}/*.md`);
  }

  if (manifest.skills) {
    for (const mirror of manifest.skills.mirrors) {
      add(`${toPosix(mirror).replace(/\/+$/, "")}/*`);
    }
  }

  if (manifest.mcp) {
    for (const client of manifest.mcp.clients) {
      if (client === "claude") add(".mcp.json");
      if (client === "codex") add(CODEX_CONFIG_PATH);
    }
  }

  return files;
}

function renderKitNotice(manifest: Manifest, scopeManifest?: ScopeManifest): string {
  const configuredMode = manifest.headers?.kitNotice;
  if (configuredMode === false) return "";
  if (manifest.skills?.metaSkill === false) return "";
  if (configuredMode === undefined && !manifest.skills) return "";

  const mode = configuredMode ?? "full";
  const buildCmd = getBuildCommand(manifest);
  const filesList = buildGeneratedFilesList(manifest, scopeManifest).join(", ");

  if (mode === "compact") {
    return `> Generated by ai-context-kit from \`.ai/\` — edit sources there and run \`${buildCmd}\` (${filesList}).\n\n`;
  }

  return [
    "## Working in this repo",
    "",
    "This repo's context and skills are managed by [ai-context-kit](https://github.com/TimCrooker/ai-context-kit). For authoring guidance, schema reference, or to add a new module/scope/skill, invoke the `/ai-context-kit` skill (or just ask about modules/scopes/skills — the skill auto-loads on those keywords).",
    "",
    `Run \`${buildCmd}\` after editing anything under \`.ai/\`. Generated files are: ${filesList}.`,
    "",
    "---",
    "",
  ].join("\n");
}

export function buildRootAgents(
  manifest: Manifest,
  modules: ContextModule[],
  mcpCatalog = "",
  scopeManifest?: ScopeManifest,
): string {
  const notice = renderKitNotice(manifest, scopeManifest);
  const base = `${notice}${modulesBody("root", modules)}`;
  const body = mcpCatalog ? `${base}\n\n${mcpCatalog.trim()}` : base;
  return withGeneratedHeader(
    getModulesSourceGlob(manifest),
    body,
    getBuildCommand(manifest),
  );
}

function includeBlocks(cwd: string, includePaths: string[]): string[] {
  return includePaths.map((includePath) => {
    const absolute = path.join(cwd, includePath);
    const body = normalizeNewlines(rewriteInlineDocRefs(readUtf8(absolute), includePath)).trim();
    if (!body) {
      throw new ContextError("AICTX_GENERATION_INVALID", `Include file is empty: ${includePath}`);
    }
    return `<!-- Source: ${toPosix(includePath)} -->\n${body}`;
  });
}

function buildScopedAgents(
  cwd: string,
  manifest: Manifest,
  scope: ScopeDefinition,
): string {
  const includes = resolveScopeIncludes(scope, "codex");
  const scopesSource = getScopesSourcePath(manifest);
  const buildCmd = getBuildCommand(manifest);
  const blocks = includeBlocks(cwd, includes);

  if (manifest.headers?.scopedIntro === false) {
    return withGeneratedHeader(scopesSource, tidySpacing(blocks.join("\n\n")), buildCmd);
  }

  const intro = [
    "# Scoped Agent Context (Generated)",
    "",
    `This file is generated from \`${scopesSource}\` by \`${buildCmd}\`.`,
    "Edit scope definitions and re-run the build instead of editing this file directly.",
    "",
    `## Scope: ${scope.id}`,
  ];

  const body = tidySpacing([intro.join("\n"), ...blocks].join("\n\n"));
  return withGeneratedHeader(scopesSource, body, buildCmd);
}

export function buildClaudeRoot(
  manifest: Manifest,
  modules: ContextModule[],
  mcpCatalog = "",
  scopeManifest?: ScopeManifest,
): string {
  const scopesSource = getScopesSourcePath(manifest);
  const modulesSource = getModulesSourceGlob(manifest);
  const buildCmd = getBuildCommand(manifest);

  const lines = [
    "# Claude Instructions",
    "",
    `This file is generated from \`${scopesSource}\` by \`${buildCmd}\`.`,
    "Edit scope definitions and re-run the build instead of editing this file directly.",
    "",
  ];

  const notice = renderKitNotice(manifest, scopeManifest);
  if (notice) {
    lines.push(notice.trimEnd());
    lines.push("");
  }

  const inlinedModules = demoteHeadingsForSection(modulesBody("root", modules), 2);

  lines.push(
    "## Shared Canonical Context (Inlined)",
    "",
    `<!-- Source: ${modulesSource} -->`,
    inlinedModules,
  );

  if (manifest.headers?.claudeNotes !== false) {
    lines.push(
      "",
      "## Claude-Specific Notes",
      "",
      "- Use scoped `CLAUDE.md` files for domain-specific, just-in-time context.",
      "- Put procedures and standards in `.ai/skills/*`, and point at them from a scoped `CLAUDE.md` so they load where the work happens.",
      "- Keep local secrets in `.ai/secrets.local.env` (gitignored).",
    );
  }

  if (mcpCatalog) {
    lines.push("", mcpCatalog.trim());
  }

  return withGeneratedHeader(scopesSource, lines.join("\n"), buildCmd);
}

function buildMcpCatalog(
  cwd: string,
  manifest: Manifest,
  preloaded?: { mcpRegistry?: McpRegistry | null; skills?: SkillSource[] },
): string {
  if (!manifest.mcp) return "";
  const reg =
    preloaded && preloaded.mcpRegistry !== undefined
      ? preloaded.mcpRegistry
      : loadMcpRegistry(cwd, manifest);
  if (!reg) return "";
  const skills =
    preloaded?.skills ??
    (manifest.skills ? discoverSkills(cwd, manifest.skills.source) : []);
  const skillNames = new Set(skills.map((s) => s.name));
  return renderMcpCatalog(reg.servers, (n) => skillNames.has(n));
}

function buildScopedClaude(
  cwd: string,
  manifest: Manifest,
  scope: ScopeDefinition,
): string {
  const includes = resolveScopeIncludes(scope, "claude");
  const scopesSource = getScopesSourcePath(manifest);
  const buildCmd = getBuildCommand(manifest);
  const blocks = includeBlocks(cwd, includes);

  if (manifest.headers?.scopedIntro === false) {
    return withGeneratedHeader(scopesSource, tidySpacing(blocks.join("\n\n")), buildCmd);
  }

  const intro = [
    "# Scoped Claude Instructions",
    "",
    `This file is generated from \`${scopesSource}\` by \`${buildCmd}\`.`,
    "Edit scope definitions and re-run the build instead of editing this file directly.",
    "",
    `## Scope: ${scope.id}`,
  ];

  const body = tidySpacing([intro.join("\n"), ...blocks].join("\n\n"));
  return withGeneratedHeader(scopesSource, body, buildCmd);
}

function buildClaudeRule(
  cwd: string,
  manifest: Manifest,
  scope: ScopeDefinition,
  outputPath: string,
): string {
  const includes = resolveScopeIncludes(scope, "claude");
  const outDir = path.dirname(path.join(cwd, outputPath));
  const scopesSource = getScopesSourcePath(manifest);
  const buildCmd = getBuildCommand(manifest);
  const lines: string[] = [];

  lines.push("---");
  lines.push("paths:");
  for (const pattern of scope.claudePaths ?? []) {
    lines.push(`  - '${pattern}'`);
  }
  lines.push("---");
  lines.push("");
  lines.push("<!--");
  lines.push("  GENERATED FILE: Do not edit directly.");
  lines.push(`  Source: ${scopesSource}`);
  lines.push(`  Build: ${buildCmd}`);
  lines.push("-->");
  lines.push("");

  for (const includePath of includes) {
    const includeAbs = path.join(cwd, includePath);
    const relative = normalizePosix(path.relative(outDir, includeAbs));
    lines.push(`@${ensureDotRelative(relative)}`);
  }

  return `${lines.join("\n").trim()}\n`;
}

export function collectGeneratedOutputs(
  cwd: string,
  manifest: Manifest,
  scopeManifest: ScopeManifest,
  modules: ContextModule[],
  preloaded?: { mcpRegistry?: McpRegistry | null; skills?: SkillSource[] },
): GeneratedOutput[] {
  const out: GeneratedOutput[] = [];
  const seen = new Set<string>();

  function add(outputPath: string, content: string, source: string): void {
    const norm = toPosix(outputPath);
    if (seen.has(norm)) {
      throw new ContextError(
        "AICTX_GENERATION_INVALID",
        `Duplicate output path '${norm}' from ${source}`,
      );
    }
    seen.add(norm);
    out.push({ path: norm, content: normalizeNewlines(content), source });
  }

  const rootOutput = manifest.targets.root;
  if (!rootOutput) {
    throw new ContextError(
      "AICTX_GENERATION_INVALID",
      "Manifest targets must define root output path",
    );
  }
  const mcpCatalog = buildMcpCatalog(cwd, manifest, preloaded);
  add(
    rootOutput,
    buildRootAgents(manifest, modules, mcpCatalog, scopeManifest),
    "target:root",
  );

  const claudeOutput = resolveClaudeRootOutput(manifest);
  if (claudeOutput) {
    add(
      claudeOutput,
      buildClaudeRoot(manifest, modules, mcpCatalog, scopeManifest),
      "claude:root",
    );
  }

  for (const scope of scopeManifest.scopes) {
    if (scope.codexAgents && scope.codexAgents.length > 0) {
      const generated = buildScopedAgents(cwd, manifest, scope);
      for (const outputPath of scope.codexAgents) {
        add(outputPath, generated, `scope:${scope.id}:codex`);
      }
    }
  }

  for (const scope of scopeManifest.scopes) {
    if (scope.claudeMemories && scope.claudeMemories.length > 0) {
      for (const outputPath of scope.claudeMemories) {
        add(
          outputPath,
          buildScopedClaude(cwd, manifest, scope),
          `scope:${scope.id}:claude-memory`,
        );
      }
    }

    if (scope.claudeRuleFile) {
      const rulesDir = scopeManifest.claudeRulesDir;
      if (!rulesDir) {
        throw new ContextError(
          "AICTX_GENERATION_INVALID",
          `Scope '${scope.id}' requested claudeRuleFile but claudeRulesDir is not defined`,
        );
      }
      const outputPath = rel(cwd, path.join(cwd, rulesDir, scope.claudeRuleFile));
      add(
        outputPath,
        buildClaudeRule(cwd, manifest, scope, outputPath),
        `scope:${scope.id}:claude-rule`,
      );
    }
  }

  for (const [target, outputPath] of Object.entries(manifest.targets)) {
    if (target === "root") {
      continue;
    }
    const norm = toPosix(outputPath);
    if (!seen.has(norm)) {
      throw new ContextError(
        "AICTX_GENERATION_INVALID",
        `Manifest target '${target}' output '${norm}' is not generated by scopes`,
      );
    }
  }

  return out;
}

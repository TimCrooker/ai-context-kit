import fs from "node:fs";
import path from "node:path";
import { exists, readUtf8 } from "./io.js";
import { resolveScopeIncludes } from "./config.js";
import { toPosix } from "./path-utils.js";
import { mirrorAgentId } from "./skills.js";
import type { ContextModule, Manifest, ScopeManifest, SkillSource } from "./types.js";

export interface ContentLintResult {
  suggestions: string[];
}

const PLACEHOLDER_PATTERN = /\b(TODO|FIXME|PLACEHOLDER|XXX)\b/i;
const GOTCHAS_HEADING_PATTERN = /^#{2,3}\s+(?:Gotchas|Pitfalls|Caveats)\b/im;
const VERIFICATION_HEADING_PATTERN = /^#{2,3}\s+(?:Verification|Testing|Checks)\b/im;
const INLINE_DISABLE_PATTERN = /<!--\s*ai-context-lint-disable(?:\s+([^>]*?))?\s*-->/gi;

const RULE_ALIASES: Record<string, string> = {
  requiregotchas: "requireGotchas",
  gotchas: "requireGotchas",
  requireverification: "requireVerification",
  verification: "requireVerification",
  minlines: "minLines",
  "min-lines": "minLines",
  "thin-content": "minLines",
  maxrootmodulelines: "maxRootModuleLines",
  "max-root-module-lines": "maxRootModuleLines",
  "max-lines": "maxRootModuleLines",
  placeholders: "placeholders",
  brokenlinks: "brokenLinks",
  "broken-links": "brokenLinks",
  orphanedsources: "orphanedSources",
  "orphaned-sources": "orphanedSources",
  skillbudgets: "skillBudgets",
  "skill-budgets": "skillBudgets",
};

export function stripFencedCodeBlocks(content: string): string {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let activeFence: string | null = null;

  for (const line of lines) {
    const match = line.match(/^\s*(`{3,}|~{3,})/);
    if (match) {
      const marker = match[1]![0]!;
      if (activeFence === null) {
        activeFence = marker;
        out.push("");
        continue;
      }
      if (activeFence === marker) {
        activeFence = null;
        out.push("");
        continue;
      }
    }
    out.push(activeFence === null ? line : "");
  }

  return out.join("\n");
}

function parseInlineDisables(content: string): Set<string> {
  const disabled = new Set<string>();
  for (const match of content.matchAll(INLINE_DISABLE_PATTERN)) {
    const rawRules = match[1]?.trim();
    if (!rawRules) {
      disabled.add("*");
      continue;
    }
    for (const token of rawRules.split(/[\s,]+/).filter(Boolean)) {
      const normalized = RULE_ALIASES[token.toLowerCase()] ?? token;
      disabled.add(normalized);
    }
  }
  return disabled;
}

function isRuleDisabled(disables: ReadonlySet<string>, rule: string): boolean {
  return disables.has("*") || disables.has(rule);
}

function globToRegex(pattern: string): RegExp {
  const clean = toPosix(pattern).replace(/^\.\//, "");
  let out = "^";
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (ch === "*" && clean[i + 1] === "*") {
      if (clean[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
      continue;
    }
    if (ch === "*") {
      out += "[^/]*";
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  out += "$";
  return new RegExp(out);
}

export function isPathIgnored(posixPath: string, ignorePaths?: string[]): boolean {
  if (!ignorePaths || ignorePaths.length === 0) return false;
  const clean = toPosix(posixPath).replace(/^\.\//, "");
  return ignorePaths.some((pattern) => globToRegex(pattern).test(clean));
}

function isPointerLine(line: string): boolean {
  if (/\[[^\]]+\]\([^)]+\)/.test(line)) return true;
  if (/`(?:\.{0,2}\/)?[A-Za-z0-9_./-]+\.md`/.test(line)) return true;
  if (/\.ai\/skills\//.test(line)) return true;
  if (/`\/[a-z0-9][a-z0-9-]*`/.test(line)) return true;
  if (/\bskills?\b/i.test(line) && /`[a-z0-9][a-z0-9-]*`/.test(line)) return true;
  return false;
}

/**
 * Detect concise pointer/router slices whose purpose is to direct agents to skills or docs.
 */
export function isPointerSlice(content: string): boolean {
  const stripped = stripFencedCodeBlocks(content).replace(/<!--[\s\S]*?-->/g, "");
  const substantive = stripped
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith("#") &&
        !/^[-*_]{3,}$/.test(line) &&
        !/^\|[\s:|-]+\|$/.test(line),
    );

  if (substantive.length === 0 || substantive.length > 25) return false;
  const pointerCount = substantive.filter(isPointerLine).length;
  if (pointerCount === 0) return false;
  if (substantive.length < 5) {
    return pointerCount >= 1;
  }
  return pointerCount / substantive.length >= 0.4;
}

export function lintContent(
  cwd: string,
  manifest: Manifest,
  scopeManifest: ScopeManifest,
  modules: ContextModule[],
): ContentLintResult {
  const suggestions: string[] = [];
  const lintedPaths = new Set<string>();
  const rules = manifest.doctor?.rules ?? {};
  const ignorePaths = manifest.doctor?.ignorePaths;

  const requireGotchas = rules.requireGotchas !== false;
  const requireVerification = rules.requireVerification !== false;
  const minLines = rules.minLines === undefined ? 5 : rules.minLines;
  const maxRootModuleLines =
    rules.maxRootModuleLines === undefined ? 80 : rules.maxRootModuleLines;
  const checkPlaceholders = rules.placeholders !== false;

  // Collect all slice/rule file paths from scope includes
  for (const scope of scopeManifest.scopes) {
    const claudeIncludes = resolveScopeIncludes(scope, "claude");
    const codexIncludes = resolveScopeIncludes(scope, "codex");
    const allIncludes = new Set([...claudeIncludes, ...codexIncludes]);

    for (const includePath of allIncludes) {
      if (lintedPaths.has(includePath)) continue;
      lintedPaths.add(includePath);

      const posixPath = toPosix(includePath);
      if (isPathIgnored(posixPath, ignorePaths)) continue;

      const abs = path.join(cwd, includePath);
      if (!exists(abs)) continue;

      const content = readUtf8(abs);
      const disables = parseInlineDisables(content);
      const codeStripped = stripFencedCodeBlocks(content);
      const pointerSlice = isPointerSlice(content);

      if (!pointerSlice) {
        if (
          requireGotchas &&
          !isRuleDisabled(disables, "requireGotchas") &&
          !GOTCHAS_HEADING_PATTERN.test(codeStripped)
        ) {
          suggestions.push(
            `${posixPath}: missing ## Gotchas section — gotchas prevent the most common agent mistakes`,
          );
        }

        if (
          requireVerification &&
          !isRuleDisabled(disables, "requireVerification") &&
          !VERIFICATION_HEADING_PATTERN.test(codeStripped)
        ) {
          suggestions.push(
            `${posixPath}: missing ## Verification section — agents need explicit commands to validate changes`,
          );
        }

        if (minLines !== false && !isRuleDisabled(disables, "minLines")) {
          const contentLines = codeStripped.split("\n").filter((line) => {
            const trimmed = line.trim();
            return trimmed.length > 0 && !trimmed.startsWith("#");
          });
          if (contentLines.length < minLines) {
            suggestions.push(
              `${posixPath}: thin content (${contentLines.length} substantive lines) — add conventions, verification commands, and gotchas`,
            );
          }
        }
      }

      if (
        checkPlaceholders &&
        !isRuleDisabled(disables, "placeholders") &&
        PLACEHOLDER_PATTERN.test(codeStripped)
      ) {
        suggestions.push(
          `${posixPath}: contains placeholder markers (TODO/FIXME) — fill in real content or remove`,
        );
      }
    }
  }

  // Check root-targeted modules for size & placeholders
  for (const mod of modules) {
    if (!mod.targets.includes("root")) continue;
    const posixPath = toPosix(mod.sourcePath);
    if (isPathIgnored(posixPath, ignorePaths)) continue;

    const abs = path.join(cwd, mod.sourcePath);
    const raw = exists(abs) ? readUtf8(abs) : mod.body;
    const disables = parseInlineDisables(raw);

    if (maxRootModuleLines !== false && !isRuleDisabled(disables, "maxRootModuleLines")) {
      const lineCount = mod.body.split("\n").length;
      if (lineCount > maxRootModuleLines) {
        suggestions.push(
          `${posixPath}: root module has ${lineCount} lines (recommended max: ${maxRootModuleLines}) — move domain details to scoped context files or skills`,
        );
      }
    }
  }

  return { suggestions };
}

function isSkippableLinkTarget(target: string): boolean {
  if (!target) return true;
  if (/^(?:https?:|mailto:|tel:|data:|#)/i.test(target)) return true;
  if (/[<>*]|\$\{|\.\.\./.test(target)) return true;
  return false;
}

function checkLinkExists(
  cwd: string,
  fileAbs: string,
  rawTarget: string,
  skillDir?: string,
): boolean {
  const withoutFragment = rawTarget
    .split("#")[0]!
    .split("?")[0]!
    .replace(/:[^/]+$/, "")
    .trim();
  if (!withoutFragment) return true;

  const fromFileDir = path.resolve(path.dirname(fileAbs), withoutFragment);
  if (fs.existsSync(fromFileDir)) return true;

  if (skillDir) {
    const fromSkillRoot = path.resolve(skillDir, withoutFragment);
    if (fs.existsSync(fromSkillRoot)) return true;
  }

  // For non-parent-relative paths, also accept repo-root resolution.
  if (!withoutFragment.startsWith("../") && (!skillDir || !withoutFragment.startsWith("./"))) {
    const fromRepoRoot = path.resolve(cwd, withoutFragment);
    if (fs.existsSync(fromRepoRoot)) return true;
  }

  return false;
}

export function findBrokenLinks(
  cwd: string,
  manifest: Manifest,
  scopeManifest: ScopeManifest,
  modules: ContextModule[],
  skills: SkillSource[],
): string[] {
  if (manifest.doctor?.rules?.brokenLinks === false) return [];
  const ignorePaths = manifest.doctor?.ignorePaths;
  const warnings: string[] = [];
  const scanned = new Set<string>();

  const filesToScan: { relPath: string; skillDir?: string; isSkillEntrypoint: boolean }[] = [];

  for (const mod of modules) {
    filesToScan.push({ relPath: toPosix(mod.sourcePath), isSkillEntrypoint: false });
  }

  for (const scope of scopeManifest.scopes) {
    for (const inc of [
      ...resolveScopeIncludes(scope, "codex"),
      ...resolveScopeIncludes(scope, "claude"),
    ]) {
      filesToScan.push({ relPath: toPosix(inc), isSkillEntrypoint: false });
    }
  }

  for (const skill of skills) {
    filesToScan.push({
      relPath: toPosix(path.relative(cwd, skill.skillMdPath)),
      skillDir: skill.dir,
      isSkillEntrypoint: true,
    });
    const refsDir = path.join(skill.dir, "references");
    if (fs.existsSync(refsDir)) {
      for (const entry of fs.readdirSync(refsDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".md")) {
          filesToScan.push({
            relPath: toPosix(path.relative(cwd, path.join(refsDir, entry.name))),
            skillDir: skill.dir,
            isSkillEntrypoint: false,
          });
        }
      }
    }
  }

  for (const { relPath, skillDir, isSkillEntrypoint } of filesToScan) {
    if (scanned.has(relPath)) continue;
    scanned.add(relPath);
    if (isPathIgnored(relPath, ignorePaths)) continue;

    const abs = path.join(cwd, relPath);
    if (!exists(abs)) continue;

    const raw = readUtf8(abs);
    const disables = parseInlineDisables(raw);
    if (isRuleDisabled(disables, "brokenLinks")) continue;

    const stripped = stripFencedCodeBlocks(raw);
    const seenTargets = new Set<string>();

    // 1. Markdown links: [label](target)
    const mdLinkRegex = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    for (const match of stripped.matchAll(mdLinkRegex)) {
      const target = match[1]!;
      if (isSkippableLinkTarget(target) || seenTargets.has(target)) continue;
      seenTargets.add(target);
      if (!checkLinkExists(cwd, abs, target, skillDir)) {
        warnings.push(`${relPath}: broken link '${target}'`);
      }
    }

    // 2. Backtick relative markdown paths (`./...md`, `../...md`)
    const relMdCodeRegex = /`((?:\.\.?\/)[^`\n\s]+?\.md)`/g;
    for (const match of stripped.matchAll(relMdCodeRegex)) {
      const target = match[1]!;
      if (isSkippableLinkTarget(target) || seenTargets.has(target)) continue;
      seenTargets.add(target);
      if (!checkLinkExists(cwd, abs, target, skillDir)) {
        warnings.push(`${relPath}: broken path reference '${target}'`);
      }
    }

    // 3. Skill entrypoint references/... or scripts/... backtick file paths
    if (isSkillEntrypoint) {
      const skillRefCodeRegex = /`((?:references|scripts)\/[^`\n\s]+)`/g;
      for (const match of stripped.matchAll(skillRefCodeRegex)) {
        const target = match[1]!;
        if (target.endsWith("/") || isSkippableLinkTarget(target) || seenTargets.has(target)) {
          continue;
        }
        seenTargets.add(target);
        if (!checkLinkExists(cwd, abs, target, skillDir)) {
          warnings.push(`${relPath}: broken skill resource reference '${target}'`);
        }
      }
    }
  }

  return warnings;
}

export function findOrphanedSources(
  cwd: string,
  manifest: Manifest,
  scopeManifest: ScopeManifest,
): string[] {
  if (manifest.doctor?.rules?.orphanedSources === false) return [];
  const ignorePaths = manifest.doctor?.ignorePaths;
  const warnings: string[] = [];

  const referencedIncludes = new Set<string>();
  const includeDirs = new Set<string>();

  for (const scope of scopeManifest.scopes) {
    for (const inc of [
      ...resolveScopeIncludes(scope, "codex"),
      ...resolveScopeIncludes(scope, "claude"),
    ]) {
      const norm = toPosix(inc).replace(/^\.\//, "");
      referencedIncludes.add(norm);
      includeDirs.add(path.posix.dirname(norm));
    }
  }

  // Also inspect nested subdirectories inside modulesDir (loadModules only reads top-level .md)
  const modulesDirAbs = path.join(cwd, manifest.modulesDir);
  if (fs.existsSync(modulesDirAbs)) {
    for (const entry of fs.readdirSync(modulesDirAbs, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const subDir = path.join(modulesDirAbs, entry.name);
      for (const subEntry of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (subEntry.isFile() && subEntry.name.endsWith(".md")) {
          const relPath = toPosix(path.relative(cwd, path.join(subDir, subEntry.name)));
          if (!isPathIgnored(relPath, ignorePaths)) {
            warnings.push(
              `Orphaned module file: ${relPath} (nested inside ${toPosix(manifest.modulesDir)} — loadModules only reads direct *.md files)`,
            );
          }
        }
      }
    }
  }

  // Scan slice/rule directories for unreferenced markdown files
  for (const dirRel of [...includeDirs].sort((a, b) => a.localeCompare(b))) {
    if (dirRel === "." || !dirRel) continue;
    const dirAbs = path.join(cwd, dirRel);
    if (!fs.existsSync(dirAbs)) continue;

    for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      if (entry.name.startsWith(".") || entry.name.toUpperCase() === "README.MD") continue;
      const relPath = toPosix(path.posix.join(dirRel, entry.name));
      if (isPathIgnored(relPath, ignorePaths)) continue;
      if (!referencedIncludes.has(relPath)) {
        warnings.push(
          `Orphaned source file: ${relPath} (not referenced by any scope in ${toPosix(manifest.scopesFile)})`,
        );
      }
    }
  }

  return warnings;
}

export interface SkillHealthReport {
  totalFrontmatterBytes: number;
  warnings: string[];
}

export function computeSkillFrontmatterBytes(skills: SkillSource[]): number {
  let total = 0;
  for (const skill of skills) {
    const raw = readUtf8(skill.skillMdPath).replace(/\r\n?/g, "\n");
    const match = raw.match(/^---\n([\s\S]*?)\n---\n?/);
    if (match && match[1] !== undefined) {
      total += Buffer.byteLength(match[1], "utf8");
    }
  }
  return total;
}

export function analyzeSkillHealth(
  cwd: string,
  manifest: Manifest,
  skills: SkillSource[],
): SkillHealthReport {
  const totalFrontmatterBytes = computeSkillFrontmatterBytes(skills);
  const warnings: string[] = [];

  if (manifest.doctor?.rules?.skillBudgets === false || !manifest.skills) {
    return { totalFrontmatterBytes, warnings };
  }

  const maxSkillLines = manifest.doctor?.maxSkillLines ?? 500;
  const ignorePaths = manifest.doctor?.ignorePaths;
  const configuredAgentIds = manifest.skills.mirrors.map((m) => mirrorAgentId(m));

  for (const skill of skills) {
    const relPath = toPosix(path.relative(cwd, skill.skillMdPath));
    if (!isPathIgnored(relPath, ignorePaths)) {
      const raw = readUtf8(skill.skillMdPath).replace(/\r\n?/g, "\n");
      const lineCount = raw.split("\n").length;
      if (lineCount > maxSkillLines) {
        warnings.push(
          `${relPath}: SKILL.md has ${lineCount} lines (recommended max: ${maxSkillLines}) — move long reference material into references/`,
        );
      }
    }

    if (skill.frontmatter.excludeAgents && skill.frontmatter.excludeAgents.length > 0) {
      const excluded = new Set(skill.frontmatter.excludeAgents);
      const remaining = configuredAgentIds.filter((id) => !excluded.has(id));
      if (remaining.length === 0) {
        warnings.push(
          `Skill '${skill.name}': excludeAgents excludes all configured mirrors (${configuredAgentIds.join(", ")}) — skill will not be emitted anywhere`,
        );
      }
    }
  }

  return { totalFrontmatterBytes, warnings };
}

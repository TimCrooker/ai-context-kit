import fs from "node:fs";
import path from "node:path";
import {
  AI_CONTEXT_DEFAULT_MAX_BYTES,
  MANIFEST_SCHEMA_JSON,
  MCP_SCHEMA_JSON,
  SCOPES_SCHEMA_JSON,
} from "@timothycrooker/ai-context-config";
import {
  loadManifest,
  loadModules,
  loadScopeManifest,
  resolveManifestPath,
  validateScopeWiring,
} from "./config.js";
import {
  computeDocChainBudget,
  computeMaxDocChainBytes,
  parseProjectDocMaxBytes,
} from "./budget.js";
import {
  CODEX_CONFIG_PATH,
  LEGACY_CODEX_MCP_PATH,
  createDefaultCodexConfig,
  hasChildAgentsMdEnabled,
  isLegacyCodexMcpFile,
  upsertTopLevelProjectDocMaxBytes,
} from "./codex-config.js";
import {
  collectGeneratedOutputs,
  resolveClaudeRootOutput,
  type GeneratedOutput,
} from "./render.js";
import {
  analyzeSkillHealth,
  computeSkillFrontmatterBytes,
  findBrokenLinks,
  findOrphanedSources,
  lintContent,
} from "./content-lint.js";
import {
  exists,
  isSymlink,
  projectMarkdownFiles,
  readSymlink,
  readUtf8,
  removeFile,
  writeUtf8,
} from "./io.js";
import { toPosix } from "./path-utils.js";
import { ContextError, formatContextError } from "./errors.js";
import {
  applySkillMirrors,
  discoverSkills,
  findOrphanedSkillMirrors,
  findStaleSwapArtifacts,
  getSkillMirrorBases,
  hasSwapArtifactName,
  inspectSkillMirrors,
  planSkillMirrors,
  readCopyMirrorMarker,
  removeSkillMirrorEntry,
  removeStaleSwapArtifacts,
  swapArtifactExclusions,
  type SwapArtifact,
} from "./skills.js";
import {
  loadMcpRegistry,
  planMcpOutputs,
  resolveSkillLink,
  scanGeneratedMcpSecrets,
} from "./mcp.js";
import type {
  BuildOptions,
  BuildResult,
  ContextModule,
  DiffItem,
  DiffReport,
  InitOptions,
  Manifest,
  McpRegistry,
  ScopeManifest,
  SkillMirrorPlan,
  SkillSource,
  Template,
  VerifyOptions,
  VerifyResult,
} from "./types.js";

const GENERATED_HEADER_MARKER = "GENERATED FILE: Do not edit directly.";
const LEGACY_SCOPE_MARKER = "Source: .ai/context/scopes.json";

const CANONICAL_SCHEMAS: Readonly<Record<string, string>> = {
  ".ai/context/schemas/manifest.schema.json": MANIFEST_SCHEMA_JSON,
  ".ai/context/schemas/scopes.schema.json": SCOPES_SCHEMA_JSON,
  ".ai/context/schemas/mcp.schema.json": MCP_SCHEMA_JSON,
};

interface LoadedProjectContext {
  manifest: Manifest;
  scopeManifest: ScopeManifest;
  modules: ContextModule[];
  wiringWarnings: string[];
  skills: SkillSource[];
  skillPlans: SkillMirrorPlan[];
  mcpRegistry: McpRegistry | null;
  docOutputs: GeneratedOutput[];
  auxOutputs: GeneratedOutput[];
  expectedProjectDocMaxBytes: number | null;
}

function gatherGeneratedFiles(cwd: string, manifest: Manifest): string[] {
  // Mirror swap leftovers may be locked, so their contents must never be read.
  const excludedDirs = swapArtifactExclusions(cwd, manifest);
  return projectMarkdownFiles(cwd, excludedDirs).filter((file) => {
    const content = readUtf8(path.join(cwd, file));
    return (
      content.includes(GENERATED_HEADER_MARKER) ||
      content.includes(LEGACY_SCOPE_MARKER)
    );
  });
}

function resolveExpectedProjectDocMaxBytes(
  cwd: string,
  manifest: Manifest,
  docOutputs: GeneratedOutput[],
  excludedPaths?: ReadonlySet<string>,
): number | null {
  const configured = manifest.codex?.projectDocMaxBytes;
  if (configured === undefined) return null;
  if (configured === "auto") {
    const computed = computeMaxDocChainBytes(
      cwd,
      "AGENTS",
      docOutputs,
      excludedPaths,
      swapArtifactExclusions(cwd, manifest),
    );
    return computed > 0 ? computed : AI_CONTEXT_DEFAULT_MAX_BYTES;
  }
  return configured;
}

function planAuxiliaryOutputs(
  cwd: string,
  manifest: Manifest,
  mcpRegistry: McpRegistry | null,
  expectedProjectDocMaxBytes: number | null,
): GeneratedOutput[] {
  const aux: GeneratedOutput[] = [];
  const hasCodexMcp = Boolean(
    manifest.mcp && mcpRegistry && manifest.mcp.clients.includes("codex"),
  );

  if (manifest.mcp && mcpRegistry) {
    aux.push(
      ...planMcpOutputs(cwd, mcpRegistry, manifest.mcp.clients, {
        defaultStdioCwd: manifest.codex?.defaultStdioCwd,
        projectDocMaxBytes: expectedProjectDocMaxBytes ?? undefined,
      }),
    );
  }

  // If manifest.codex.projectDocMaxBytes is configured WITHOUT a codex MCP client,
  // still keep .codex/config.toml's top-level project_doc_max_bytes synced.
  if (!hasCodexMcp && expectedProjectDocMaxBytes !== null) {
    const abs = path.join(cwd, CODEX_CONFIG_PATH);
    const updated = exists(abs)
      ? upsertTopLevelProjectDocMaxBytes(readUtf8(abs), expectedProjectDocMaxBytes)
      : createDefaultCodexConfig(expectedProjectDocMaxBytes);
    aux.push({
      path: CODEX_CONFIG_PATH,
      content: updated,
      source: "codex:config",
    });
  }

  return aux;
}

function loadProjectContext(
  cwd: string,
  manifestPath?: string,
): LoadedProjectContext {
  const manifest = loadManifest(cwd, manifestPath);
  const scopeManifest = loadScopeManifest(cwd, manifest);
  const modules = loadModules(cwd, manifest);
  const wiring = validateScopeWiring(cwd, manifest, scopeManifest);
  const skills = manifest.skills
    ? discoverSkills(cwd, manifest.skills.source)
    : [];
  const skillPlans = manifest.skills
    ? planSkillMirrors(cwd, manifest, skills)
    : [];
  const mcpRegistry = manifest.mcp ? loadMcpRegistry(cwd, manifest) : null;
  const docOutputs = collectGeneratedOutputs(
    cwd,
    manifest,
    scopeManifest,
    modules,
    { mcpRegistry, skills },
  );
  const expectedProjectDocMaxBytes = resolveExpectedProjectDocMaxBytes(
    cwd,
    manifest,
    docOutputs,
  );
  const auxOutputs = planAuxiliaryOutputs(
    cwd,
    manifest,
    mcpRegistry,
    expectedProjectDocMaxBytes,
  );

  return {
    manifest,
    scopeManifest,
    modules,
    wiringWarnings: wiring.warnings,
    skills,
    skillPlans,
    mcpRegistry,
    docOutputs,
    auxOutputs,
    expectedProjectDocMaxBytes,
  };
}

function writeOutputs(
  cwd: string,
  manifest: Manifest,
  outputs: GeneratedOutput[],
  options: BuildOptions,
): BuildResult {
  const result: BuildResult = {
    written: [],
    unchanged: [],
    removed: [],
    warnings: [],
    upToDate: true,
  };

  for (const output of outputs) {
    const abs = path.join(cwd, output.path);
    const hasExisting = exists(abs);
    const existing = hasExisting ? readUtf8(abs) : null;
    if (existing === output.content) {
      result.unchanged.push(output.path);
      continue;
    }

    result.upToDate = false;
    if (!options.check && !options.dryRun) {
      writeUtf8(abs, output.content);
    }
    result.written.push(output.path);
  }

  if (options.removeOrphans) {
    const expected = new Set(outputs.map((o) => o.path));
    const generatedFiles = gatherGeneratedFiles(cwd, manifest);
    for (const generated of generatedFiles) {
      if (!expected.has(generated)) {
        result.upToDate = false;
        if (!options.check && !options.dryRun) {
          removeFile(path.join(cwd, generated));
        }
        result.removed.push(generated);
      }
    }
  }

  return result;
}

function unreadableSwapArtifactWarning(cwd: string, artifact: SwapArtifact): string {
  return `Could not check whether ${toPosix(path.relative(cwd, artifact.path))} is a stale skill mirror backup (${artifact.reason}). It was left in place and its contents are ignored; the next build will check again`;
}

function staleSwapArtifactWarnings(cwd: string, manifest: Manifest): string[] {
  const buildCmd = manifest.headers?.buildCommand ?? "ai-context build";
  return findStaleSwapArtifacts(cwd, manifest).map((artifact) =>
    artifact.state === "unreadable"
      ? unreadableSwapArtifactWarning(cwd, artifact)
      : `Stale skill mirror backup left on disk: ${toPosix(path.relative(cwd, artifact.path))}. Run: ${buildCmd} (or delete it manually)`,
  );
}

function buildFromContext(
  cwd: string,
  ctx: LoadedProjectContext,
  options: BuildOptions,
): BuildResult {
  const result = writeOutputs(cwd, ctx.manifest, ctx.docOutputs, options);
  const removedMarkdownOrphans = [...result.removed];
  result.warnings.push(...ctx.wiringWarnings);

  if (ctx.manifest.skills) {
    const activeNames = ctx.skills.map((s) => s.name);
    const plannedPaths = ctx.skillPlans.map((p) => p.mirror);

    if (!options.dryRun && !options.check) {
      const apply = applySkillMirrors(ctx.skillPlans, { repoRoot: cwd });
      if (apply.failed.length > 0) {
        const firstErr = apply.failed[0]!.error;
        if (firstErr instanceof ContextError) {
          throw firstErr;
        }
        throw new ContextError(
          "AICTX_SKILL_MIRROR_CONFLICT",
          apply.failed.map((f) => f.reason).join("\n"),
        );
      }
      for (const plan of apply.written) {
        result.written.push(toPosix(path.relative(cwd, plan.mirror)));
        result.upToDate = false;
      }
      for (const plan of apply.unchanged) {
        result.unchanged.push(toPosix(path.relative(cwd, plan.mirror)));
      }
      for (const plan of apply.fallbackToCopy) {
        const relPath = toPosix(path.relative(cwd, plan.mirror));
        result.written.push(relPath);
        result.upToDate = false;
        result.warnings.push(
          `Skill mirror at ${relPath} used copy-fallback (no symlink support)`,
        );
      }
      // Runs after the mirrors are applied so it covers backups this build could not
      // remove as well as leftovers from earlier builds.
      const swept = removeStaleSwapArtifacts(cwd, ctx.manifest);
      for (const artifact of swept.removed) {
        result.removed.push(toPosix(path.relative(cwd, artifact)));
        result.upToDate = false;
      }
      for (const { path: artifact, reason } of swept.failed) {
        result.warnings.push(
          `Could not remove stale skill mirror backup ${toPosix(path.relative(cwd, artifact))} (${reason}). The next build will retry; it is safe to delete manually`,
        );
      }
      for (const artifact of swept.unreadable) {
        result.warnings.push(unreadableSwapArtifactWarning(cwd, artifact));
      }
      if (options.removeOrphans) {
        const orphans = findOrphanedSkillMirrors(
          cwd,
          ctx.manifest,
          activeNames,
          plannedPaths,
        );
        for (const orphan of orphans) {
          removeSkillMirrorEntry(orphan);
          result.removed.push(toPosix(path.relative(cwd, orphan)));
          result.upToDate = false;
        }
      }
    } else {
      // dryRun / check: inspect mirror status via shared helper without touching disk
      const inspections = inspectSkillMirrors(cwd, ctx.skillPlans);
      for (const item of inspections) {
        if (item.status === "conflict") {
          throw new ContextError(
            "AICTX_SKILL_MIRROR_CONFLICT",
            `Cannot create skill mirror at ${item.relPath}: a real file or directory exists there. Either delete it or move skill source elsewhere.`,
          );
        }
        if (
          item.status === "missing" ||
          item.status === "wrong-target" ||
          item.status === "stale-copy"
        ) {
          result.written.push(item.relPath);
          result.upToDate = false;
        } else {
          result.unchanged.push(item.relPath);
        }
      }
      result.warnings.push(...staleSwapArtifactWarnings(cwd, ctx.manifest));
      if (options.removeOrphans) {
        const orphans = findOrphanedSkillMirrors(
          cwd,
          ctx.manifest,
          activeNames,
          plannedPaths,
        );
        for (const orphan of orphans) {
          result.removed.push(toPosix(path.relative(cwd, orphan)));
          result.upToDate = false;
        }
      }
    }
  }

  let auxOutputs = ctx.auxOutputs;
  if (
    options.removeOrphans &&
    removedMarkdownOrphans.length > 0 &&
    ctx.manifest.codex?.projectDocMaxBytes === "auto"
  ) {
    const recomputedMaxBytes = resolveExpectedProjectDocMaxBytes(
      cwd,
      ctx.manifest,
      ctx.docOutputs,
      new Set(removedMarkdownOrphans.map((p) => toPosix(p))),
    );
    if (recomputedMaxBytes !== ctx.expectedProjectDocMaxBytes) {
      auxOutputs = planAuxiliaryOutputs(
        cwd,
        ctx.manifest,
        ctx.mcpRegistry,
        recomputedMaxBytes,
      );
    }
  }

  if (auxOutputs.length > 0) {
    // Never pass removeOrphans here: writeOutputs' orphan scan checks markdown files.
    const auxResult = writeOutputs(cwd, ctx.manifest, auxOutputs, {
      ...options,
      removeOrphans: false,
    });
    result.written.push(...auxResult.written);
    result.unchanged.push(...auxResult.unchanged);
    if (!auxResult.upToDate) result.upToDate = false;
  }

  // Handle legacy dead .codex/mcp.toml
  if (isLegacyCodexMcpFile(cwd)) {
    if (options.removeOrphans) {
      result.upToDate = false;
      if (!options.check && !options.dryRun) {
        removeFile(path.join(cwd, LEGACY_CODEX_MCP_PATH));
      }
      result.removed.push(LEGACY_CODEX_MCP_PATH);
    } else {
      result.warnings.push(
        `Legacy generated file ${LEGACY_CODEX_MCP_PATH} detected; Codex MCP servers are now managed directly inside ${CODEX_CONFIG_PATH}. Run: ai-context build --remove-orphans`,
      );
    }
  }

  return result;
}

export function buildAll(cwd: string, options: BuildOptions = {}): BuildResult {
  const ctx = loadProjectContext(cwd, options.manifestPath);
  return buildFromContext(cwd, ctx, options);
}

function diffFromContext(cwd: string, ctx: LoadedProjectContext): DiffReport {
  const items: DiffItem[] = [];

  for (const output of [...ctx.docOutputs, ...ctx.auxOutputs]) {
    const abs = path.join(cwd, output.path);
    if (!exists(abs)) {
      items.push({ path: output.path, type: "create" });
      continue;
    }
    if (readUtf8(abs) !== output.content) {
      items.push({ path: output.path, type: "update" });
    }
  }

  const expectedDocs = new Set(ctx.docOutputs.map((o) => o.path));
  for (const generated of gatherGeneratedFiles(cwd, ctx.manifest)) {
    if (!expectedDocs.has(generated)) {
      items.push({ path: generated, type: "delete" });
    }
  }

  if (isLegacyCodexMcpFile(cwd)) {
    items.push({ path: LEGACY_CODEX_MCP_PATH, type: "delete" });
  }

  if (ctx.manifest.skills) {
    const inspections = inspectSkillMirrors(cwd, ctx.skillPlans);
    for (const item of inspections) {
      if (item.status === "conflict") {
        throw new ContextError(
          "AICTX_SKILL_MIRROR_CONFLICT",
          `Cannot create skill mirror at ${item.relPath}: a real file or directory exists there. Either delete it or move skill source elsewhere.`,
        );
      }
      if (item.status === "missing") {
        items.push({ path: item.relPath, type: "create" });
      } else if (item.status === "wrong-target" || item.status === "stale-copy") {
        items.push({ path: item.relPath, type: "update" });
      }
    }
    const activeNames = ctx.skills.map((s) => s.name);
    for (const orphan of findOrphanedSkillMirrors(
      cwd,
      ctx.manifest,
      activeNames,
      ctx.skillPlans.map((p) => p.mirror),
    )) {
      items.push({ path: toPosix(path.relative(cwd, orphan)), type: "delete" });
    }
  }

  items.sort((a, b) => a.path.localeCompare(b.path));
  return { items };
}

export function diffGenerated(
  cwd: string,
  options: BuildOptions = {},
): DiffReport {
  const ctx = loadProjectContext(cwd, options.manifestPath);
  return diffFromContext(cwd, ctx);
}

function validateMcpSkillLinks(ctx: LoadedProjectContext): void {
  if (!ctx.mcpRegistry) return;
  const skillNames = new Set(ctx.skills.map((s) => s.name));
  for (const server of ctx.mcpRegistry.servers) {
    if (server.skill) {
      resolveSkillLink(server, (name) => skillNames.has(name));
    }
  }
}

function verifyManifestBudgets(
  cwd: string,
  ctx: LoadedProjectContext,
  errors: string[],
): void {
  const budgets = ctx.manifest.budgets;
  if (!budgets) return;

  if (budgets.rootDocMaxBytes !== undefined) {
    const rootPaths = new Set<string>(
      ctx.manifest.targets.root ? [toPosix(ctx.manifest.targets.root)] : [],
    );
    const claudeRoot = resolveClaudeRootOutput(ctx.manifest);
    if (claudeRoot) rootPaths.add(claudeRoot);
    for (const rootPath of rootPaths) {
      const abs = path.join(cwd, rootPath);
      if (!exists(abs)) continue;
      const bytes = fs.readFileSync(abs).length;
      if (bytes > budgets.rootDocMaxBytes) {
        errors.push(
          `Root doc budget exceeded (${budgets.rootDocMaxBytes}): ${rootPath}=${bytes}`,
        );
      }
    }
  }

  if (budgets.scopedDocMaxBytes !== undefined) {
    const rootPaths = new Set<string>(
      ctx.manifest.targets.root ? [toPosix(ctx.manifest.targets.root)] : [],
    );
    const claudeRoot = resolveClaudeRootOutput(ctx.manifest);
    if (claudeRoot) rootPaths.add(claudeRoot);
    for (const output of ctx.docOutputs) {
      if (rootPaths.has(output.path)) continue;
      const abs = path.join(cwd, output.path);
      if (!exists(abs)) continue;
      const bytes = fs.readFileSync(abs).length;
      if (bytes > budgets.scopedDocMaxBytes) {
        errors.push(
          `Scoped doc budget exceeded (${budgets.scopedDocMaxBytes}): ${output.path}=${bytes}`,
        );
      }
    }
  }

  if (budgets.scopedChainMaxBytes !== undefined) {
    const strictChain = computeDocChainBudget(cwd, {
      maxBytes: budgets.scopedChainMaxBytes,
      excludedDirs: swapArtifactExclusions(cwd, ctx.manifest),
    });
    if (strictChain) {
      for (const entry of strictChain.entries) {
        if (entry.docName === "AGENTS" && entry.violations.length > 0) {
          errors.push(
            `AGENTS scopedChainMaxBytes budget exceeded (${budgets.scopedChainMaxBytes}): ${entry.violations
              .map((v) => `${v.directory}=${v.totalBytes}`)
              .join(", ")}`,
          );
        }
      }
    }
  }

  if (budgets.skillFrontmatterMaxBytes !== undefined && ctx.manifest.skills) {
    const totalBytes = computeSkillFrontmatterBytes(ctx.skills);
    if (totalBytes > budgets.skillFrontmatterMaxBytes) {
      errors.push(
        `Skill frontmatter budget exceeded (${budgets.skillFrontmatterMaxBytes}): total=${totalBytes} across ${ctx.skills.length} skills`,
      );
    }
  }
}

function verifyFromContext(
  cwd: string,
  ctx: LoadedProjectContext,
  options: VerifyOptions,
): VerifyResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Validate explicit MCP skill links across ALL servers (not only context:true)
  try {
    validateMcpSkillLinks(ctx);
  } catch (err) {
    errors.push(formatContextError(err));
  }

  // Check outputs & mirrors without throwing early on skill conflict so we report everything
  let buildUpToDate = true;
  const docCheck = writeOutputs(cwd, ctx.manifest, ctx.docOutputs, {
    manifestPath: options.manifestPath,
    check: true,
    dryRun: true,
    removeOrphans: false,
  });
  warnings.push(...ctx.wiringWarnings);
  if (!docCheck.upToDate) buildUpToDate = false;

  if (ctx.auxOutputs.length > 0) {
    const auxCheck = writeOutputs(cwd, ctx.manifest, ctx.auxOutputs, {
      manifestPath: options.manifestPath,
      check: true,
      dryRun: true,
      removeOrphans: false,
    });
    if (!auxCheck.upToDate) buildUpToDate = false;
  }

  if (isLegacyCodexMcpFile(cwd)) {
    warnings.push(
      `Legacy generated file ${LEGACY_CODEX_MCP_PATH} detected; Codex MCP servers are now managed directly inside ${CODEX_CONFIG_PATH}. Run: ai-context build --remove-orphans`,
    );
  }

  if (ctx.manifest.skills) {
    const inspections = inspectSkillMirrors(cwd, ctx.skillPlans);
    for (const item of inspections) {
      switch (item.status) {
        case "missing":
          buildUpToDate = false;
          errors.push(`Skill mirror missing: ${item.relPath}`);
          break;
        case "wrong-target":
          buildUpToDate = false;
          errors.push(
            `Skill mirror points at wrong target: ${item.relPath} → ${item.actualTarget ?? ""} (expected ${item.expectedTarget})`,
          );
          break;
        case "stale-copy":
          buildUpToDate = false;
          errors.push(`Skill mirror copy is out of date: ${item.relPath}`);
          break;
        case "conflict":
          buildUpToDate = false;
          errors.push(
            `[AICTX_SKILL_MIRROR_CONFLICT] Skill mirror conflict at ${item.relPath}: a non-managed file or directory exists there`,
          );
          break;
        case "ok-symlink":
        case "ok-copy":
          break;
      }
    }
    warnings.push(...staleSwapArtifactWarnings(cwd, ctx.manifest));
  }

  if (!buildUpToDate) {
    const buildCmd = ctx.manifest.headers?.buildCommand ?? "ai-context build";
    errors.push(`Generated outputs are out of date. Run: ${buildCmd}`);
  }

  // Verify synced project_doc_max_bytes when manifest.codex.projectDocMaxBytes is configured
  if (ctx.expectedProjectDocMaxBytes !== null) {
    const actualMax = parseProjectDocMaxBytes(cwd);
    if (actualMax !== ctx.expectedProjectDocMaxBytes) {
      const buildCmd = ctx.manifest.headers?.buildCommand ?? "ai-context build";
      errors.push(
        `${CODEX_CONFIG_PATH} project_doc_max_bytes (${actualMax ?? "missing"}) does not match expected ${ctx.expectedProjectDocMaxBytes}. Run: ${buildCmd}`,
      );
    }
  }

  // Structured secret scan on managed MCP config files
  if (ctx.manifest.mcp && ctx.mcpRegistry) {
    for (const out of ctx.auxOutputs) {
      if (!out.source.startsWith("mcp:")) continue;
      const abs = path.join(cwd, out.path);
      if (!exists(abs)) continue;
      const leaks = scanGeneratedMcpSecrets(out.path, readUtf8(abs));
      for (const leak of leaks) {
        errors.push(
          `[AICTX_MCP_SECRET_LEAK] Possible secret literal in managed file ${leak}; use a \${VAR} reference`,
        );
      }
    }
  }

  // Check orphaned generated markdown files and orphaned skill mirrors
  const expectedDocs = new Set(ctx.docOutputs.map((o) => o.path));
  const orphanPaths: string[] = [];
  for (const generated of gatherGeneratedFiles(cwd, ctx.manifest)) {
    if (!expectedDocs.has(generated)) {
      orphanPaths.push(generated);
    }
  }
  if (ctx.manifest.skills) {
    const activeNames = ctx.skills.map((s) => s.name);
    for (const orphan of findOrphanedSkillMirrors(
      cwd,
      ctx.manifest,
      activeNames,
      ctx.skillPlans.map((p) => p.mirror),
    )) {
      orphanPaths.push(toPosix(path.relative(cwd, orphan)));
    }
  }
  if (orphanPaths.length > 0) {
    orphanPaths.sort((a, b) => a.localeCompare(b));
    errors.push(`Unmanaged generated files detected: ${orphanPaths.join(", ")}`);
  }

  // Budgets: Codex AGENTS chain vs .codex/config.toml project_doc_max_bytes,
  // Claude CLAUDE chain vs manifest.budgets.scopedChainMaxBytes (if configured).
  const codexMax = parseProjectDocMaxBytes(cwd);
  if (codexMax === null) {
    const msg =
      "No .codex/config.toml project_doc_max_bytes detected; skipping budget checks";
    if (options.strictCodexConfig) {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  }

  const budgetReport = computeDocChainBudget(cwd, {
    codexMaxBytes: codexMax,
    claudeMaxBytes: ctx.manifest.budgets?.scopedChainMaxBytes ?? null,
    excludedDirs: swapArtifactExclusions(cwd, ctx.manifest),
  });

  if (budgetReport) {
    for (const entry of budgetReport.entries) {
      if (entry.violations.length > 0) {
        errors.push(
          `${entry.docName} budget exceeded (${entry.maxBytes}): ${entry.violations
            .map((v) => `${v.directory}=${v.totalBytes}`)
            .join(", ")}`,
        );
      }
    }
  }

  verifyManifestBudgets(cwd, ctx, errors);

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    budgetReport: budgetReport ?? undefined,
  };
}

export function verifyAll(
  cwd: string,
  options: VerifyOptions = {},
): VerifyResult {
  try {
    const ctx = loadProjectContext(cwd, options.manifestPath);
    return verifyFromContext(cwd, ctx, options);
  } catch (error) {
    return {
      ok: false,
      errors: [formatContextError(error)],
      warnings: [],
    };
  }
}

export function lintConfig(
  cwd: string,
  manifestPath?: string,
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  try {
    const manifest = loadManifest(cwd, manifestPath);
    const scopes = loadScopeManifest(cwd, manifest);
    validateScopeWiring(cwd, manifest, scopes);
    loadModules(cwd, manifest);
    const skills = manifest.skills
      ? discoverSkills(cwd, manifest.skills.source)
      : [];
    if (manifest.skills) {
      planSkillMirrors(cwd, manifest, skills); // triggers AICTX_SKILL_SCOPE_UNKNOWN / AGENT_UNKNOWN
    }
    if (manifest.mcp) {
      const reg = loadMcpRegistry(cwd, manifest);
      if (reg) {
        const skillNames = new Set(skills.map((s) => s.name));
        for (const server of reg.servers) {
          if (server.skill) {
            resolveSkillLink(server, (name) => skillNames.has(name));
          }
        }
      }
    }
  } catch (error) {
    errors.push(formatContextError(error));
  }
  return { ok: errors.length === 0, errors };
}

function checkStaleSchemas(cwd: string): string[] {
  const suggestions: string[] = [];
  for (const [relPath, canonicalRaw] of Object.entries(CANONICAL_SCHEMAS)) {
    const abs = path.join(cwd, relPath);
    if (!exists(abs)) continue;
    try {
      const actualObj = JSON.parse(readUtf8(abs));
      const canonicalObj = JSON.parse(canonicalRaw);
      if (JSON.stringify(actualObj) !== JSON.stringify(canonicalObj)) {
        suggestions.push(
          `Stale schema file ${relPath} — run 'ai-context init --upgrade' to update schemas`,
        );
      }
    } catch {
      suggestions.push(
        `Invalid JSON in schema file ${relPath} — run 'ai-context init --upgrade' to refresh`,
      );
    }
  }
  return suggestions;
}

export function doctor(
  cwd: string,
  manifestPath?: string,
): { issues: string[]; suggestions: string[] } {
  const issues: string[] = [];
  const suggestions: string[] = [];
  const seenIssues = new Set<string>();
  const seenSuggestions = new Set<string>();

  const addIssue = (msg: string): void => {
    if (!seenIssues.has(msg)) {
      seenIssues.add(msg);
      issues.push(msg);
    }
  };
  const addSuggestion = (msg: string): void => {
    if (!seenSuggestions.has(msg)) {
      seenSuggestions.add(msg);
      suggestions.push(msg);
    }
  };

  const manifestResolved = resolveManifestPath(cwd, manifestPath);
  if (!exists(manifestResolved)) {
    addIssue(`Missing manifest at ${toPosix(path.relative(cwd, manifestResolved))}`);
    addSuggestion("Run: ai-context init");
    return { issues, suggestions };
  }

  let ctx: LoadedProjectContext;
  try {
    ctx = loadProjectContext(cwd, manifestPath);
  } catch (error) {
    addIssue(formatContextError(error));
    return { issues, suggestions };
  }

  const verify = verifyFromContext(cwd, ctx, { manifestPath });
  for (const err of verify.errors) addIssue(err);
  for (const warn of verify.warnings) addSuggestion(warn);

  const buildCmd = ctx.manifest.headers?.buildCommand ?? "ai-context build";
  const warnPercent = ctx.manifest.doctor?.budgetWarnPercent ?? 80;

  // 1. Doc-chain budget summary + headroom warning
  if (verify.budgetReport) {
    const isAutoCodex = ctx.manifest.codex?.projectDocMaxBytes === "auto";
    for (const entry of verify.budgetReport.entries) {
      const pct = entry.maxBytes > 0 ? Math.round((entry.worst.totalBytes / entry.maxBytes) * 100) : 0;
      if (entry.docName === "AGENTS" && isAutoCodex) {
        addSuggestion(
          `AGENTS doc-chain budget: worst ${entry.worst.directory}=${entry.worst.totalBytes}/${entry.maxBytes} B (auto-sized)`,
        );
      } else if (pct >= warnPercent && entry.violations.length === 0) {
        addSuggestion(
          `${entry.docName} doc-chain budget at ${pct}% (${entry.worst.totalBytes}/${entry.maxBytes} B in ${entry.worst.directory}) — approaching limit`,
        );
      }
    }
  }

  // Manifest budget headroom warnings
  const budgets = ctx.manifest.budgets;
  if (budgets?.rootDocMaxBytes) {
    const rootPaths = new Set<string>(
      ctx.manifest.targets.root ? [toPosix(ctx.manifest.targets.root)] : [],
    );
    const claudeRoot = resolveClaudeRootOutput(ctx.manifest);
    if (claudeRoot) rootPaths.add(claudeRoot);
    for (const rootPath of rootPaths) {
      const abs = path.join(cwd, rootPath);
      if (!exists(abs)) continue;
      const bytes = fs.readFileSync(abs).length;
      const pct = Math.round((bytes / budgets.rootDocMaxBytes) * 100);
      if (pct >= warnPercent && bytes <= budgets.rootDocMaxBytes) {
        addSuggestion(
          `Root doc ${rootPath} at ${pct}% of rootDocMaxBytes (${bytes}/${budgets.rootDocMaxBytes} B)`,
        );
      }
    }
  }

  // 2. Content quality lint
  const contentResult = lintContent(cwd, ctx.manifest, ctx.scopeManifest, ctx.modules);
  for (const s of contentResult.suggestions) addSuggestion(s);

  // 3. Broken internal links
  for (const broken of findBrokenLinks(
    cwd,
    ctx.manifest,
    ctx.scopeManifest,
    ctx.modules,
    ctx.skills,
  )) {
    addSuggestion(broken);
  }

  // 4. Orphaned source markdown files
  const generatedDocPaths = new Set(ctx.docOutputs.map((o) => toPosix(o.path)));
  for (const orphan of findOrphanedSources(
    cwd,
    ctx.manifest,
    ctx.scopeManifest,
    generatedDocPaths,
  )) {
    addSuggestion(orphan);
  }

  // 5. Skill health & broken mirror check (deduplicated against verifyAll)
  if (ctx.manifest.skills) {
    const skillHealth = analyzeSkillHealth(cwd, ctx.manifest, ctx.skills);
    for (const w of skillHealth.warnings) addSuggestion(w);

    if (budgets?.skillFrontmatterMaxBytes) {
      const pct = Math.round(
        (skillHealth.totalFrontmatterBytes / budgets.skillFrontmatterMaxBytes) * 100,
      );
      if (
        pct >= warnPercent &&
        skillHealth.totalFrontmatterBytes <= budgets.skillFrontmatterMaxBytes
      ) {
        addSuggestion(
          `Skill frontmatter at ${pct}% of skillFrontmatterMaxBytes (${skillHealth.totalFrontmatterBytes}/${budgets.skillFrontmatterMaxBytes} B across ${ctx.skills.length} skills)`,
        );
      }
    }

    // Broken symlinks whose target was deleted (only surface if not already reported)
    const plannedMirrors = new Set(ctx.skillPlans.map((p) => p.mirror));
    for (const base of getSkillMirrorBases(cwd, ctx.manifest)) {
      if (!fs.existsSync(base)) continue;
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        const full = path.join(base, entry.name);
        // Never a mirror; verify already reports the ones the kit left behind.
        if (hasSwapArtifactName(entry.name)) continue;
        const relPath = toPosix(path.relative(cwd, full));
        if (isSymlink(full)) {
          const target = readSymlink(full);
          if (target !== null) {
            const resolved = path.resolve(path.dirname(full), target);
            if (!fs.existsSync(resolved)) {
              addIssue(`Skill mirror broken (target missing): ${relPath}`);
              addSuggestion(`Run: ${buildCmd} --remove-orphans`);
            }
          }
          if (!plannedMirrors.has(full)) {
            addSuggestion(`Run: ${buildCmd} --remove-orphans`);
          }
        } else if (readCopyMirrorMarker(full) !== null && !plannedMirrors.has(full)) {
          addSuggestion(`Run: ${buildCmd} --remove-orphans`);
        }
      }
    }
  }

  // 6. Codex config health: child_agents_md = true when scoped AGENTS.md exist
  const hasScopedCodexAgents = ctx.scopeManifest.scopes.some(
    (s) => (s.codexAgents?.length ?? 0) > 0,
  );
  const codexConfigAbs = path.join(cwd, CODEX_CONFIG_PATH);
  if (hasScopedCodexAgents && exists(codexConfigAbs)) {
    const codexContent = readUtf8(codexConfigAbs);
    if (!hasChildAgentsMdEnabled(codexContent)) {
      addSuggestion(
        `${CODEX_CONFIG_PATH} is missing [features] child_agents_md = true (recommended when scoped AGENTS.md files exist)`,
      );
    }
  }

  // 7. Stale repo-local schemas
  for (const stale of checkStaleSchemas(cwd)) {
    addSuggestion(stale);
  }

  if (issues.length === 0 && suggestions.length === 0) {
    addSuggestion("System looks healthy. Run ai-context diff before major scope changes.");
  }

  return { issues, suggestions };
}

function isBundledMetaSkillPath(filePath: string): boolean {
  return (
    filePath.startsWith(".ai/skills/ai-context-kit/") ||
    filePath.startsWith(".ai/skills/ai-context-migrate/")
  );
}

function isRepoSchemaPath(filePath: string): boolean {
  return filePath.startsWith(".ai/context/schemas/") && filePath.endsWith(".json");
}

function upgradeExistingManifest(
  manifestAbs: string,
  templateManifestContent: string,
): boolean {
  const existingRaw = readUtf8(manifestAbs);
  let existing: Record<string, unknown>;
  let templateObj: Record<string, unknown>;
  try {
    existing = JSON.parse(existingRaw) as Record<string, unknown>;
    templateObj = JSON.parse(templateManifestContent) as Record<string, unknown>;
  } catch {
    return false;
  }

  let changed = false;
  if (existing.skills === undefined && templateObj.skills !== undefined) {
    existing.skills = templateObj.skills;
    changed = true;
  }

  if (changed) {
    writeUtf8(manifestAbs, JSON.stringify(existing, null, 2) + "\n");
  }
  return changed;
}

export function initProject(
  cwd: string,
  template: Template,
  options: InitOptions = {},
): string[] {
  const written: string[] = [];
  const manifestAbs = path.join(cwd, ".ai/context/manifest.json");
  const hasExistingManifest = exists(manifestAbs);

  // In upgrade mode, check if existing manifest explicitly opts out of metaSkill.
  let existingMetaSkillDisabled = false;
  if (options.upgrade && hasExistingManifest) {
    try {
      const parsed = JSON.parse(readUtf8(manifestAbs)) as {
        skills?: { metaSkill?: boolean };
      };
      if (parsed.skills?.metaSkill === false) {
        existingMetaSkillDisabled = true;
      }
    } catch {
      // ignore parse error; handled downstream
    }
  }

  for (const file of template.files) {
    const abs = path.join(cwd, file.path);
    const fileExists = fs.existsSync(abs);
    const isManifestFile = file.path === ".ai/context/manifest.json";
    const isMetaSkillFile = isBundledMetaSkillPath(file.path);
    const isSchemaFile = isRepoSchemaPath(file.path);
    const normalizedContent = file.content.endsWith("\n")
      ? file.content
      : `${file.content}\n`;

    if (options.upgrade && hasExistingManifest && !options.force) {
      if (isManifestFile) {
        if (upgradeExistingManifest(abs, file.content)) {
          written.push(file.path);
        }
        continue;
      }
      if (isSchemaFile) {
        if (!fileExists || readUtf8(abs) !== normalizedContent) {
          writeUtf8(abs, normalizedContent);
          written.push(file.path);
        }
        continue;
      }
      if (isMetaSkillFile) {
        if (fileExists) {
          if (options.refreshMetaSkill) {
            writeUtf8(abs, normalizedContent);
            written.push(file.path);
          }
        } else if (!existingMetaSkillDisabled || options.refreshMetaSkill) {
          writeUtf8(abs, normalizedContent);
          written.push(file.path);
        }
        continue;
      }
      // Do not seed or overwrite template sample modules, rules, scopes, or dotfiles
      // in an already-initialized repo.
      continue;
    }

    if (fileExists && !options.force) {
      if (options.upgrade) {
        continue;
      }
      throw new ContextError(
        "AICTX_INIT_FAILED",
        `Refusing to overwrite existing file without --force: ${toPosix(path.relative(cwd, abs))}`,
      );
    }

    writeUtf8(abs, normalizedContent);
    written.push(file.path);
  }

  if (options.upgrade) {
    try {
      const buildResult = buildAll(cwd);
      for (const f of buildResult.written) {
        if (!written.includes(f)) written.push(f);
      }
    } catch {
      // non-fatal in upgrade mode
    }
  }

  return written.sort((a, b) => a.localeCompare(b));
}

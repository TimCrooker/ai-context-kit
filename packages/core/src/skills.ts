import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { ContextError } from "./errors.js";
import {
  readUtf8,
  createSymlink,
  isSymlink,
  readSymlink,
  removeSymlink,
  copyDirRecursive,
  restoreExecBits,
  writeUtf8,
} from "./io.js";
import { parseFrontMatter } from "./front-matter.js";
import { toPosix } from "./path-utils.js";
import type {
  SkillFrontmatter,
  SkillSource,
  Manifest,
  SkillMirrorPlan,
} from "./types.js";

// Lowercase alphanumerics + single hyphens; no leading/trailing hyphen, no consecutive hyphens.
export const SKILL_NAME_PATTERN = /^[a-z0-9](?:-?[a-z0-9]+)*$/;
export const MAX_SKILL_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;

export const COPY_MIRROR_MARKER_FILE = ".ai-context-mirror.json";

// Temporary siblings createMirrorSymlink uses to swap a copy mirror for a symlink:
// `.<skill>.aictx-link-<pid>-<nonce>` and `.<skill>.aictx-bak-<pid>-<nonce>`.
const SWAP_LINK_TAG = "aictx-link";
const SWAP_BACKUP_TAG = "aictx-bak";
const SWAP_ARTIFACT_PATTERN = new RegExp(
  `^\\.(.+)\\.(${SWAP_LINK_TAG}|${SWAP_BACKUP_TAG})-\\d+-[0-9a-f]{12}$`,
);

export interface CopyMirrorMarker {
  generatedBy: "ai-context-kit";
  source: string;
  digest: string;
}

export function isValidSkillName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_SKILL_NAME_LENGTH && SKILL_NAME_PATTERN.test(name);
}

export function parseSkillFrontmatter(
  raw: string,
  expectedName: string,
  sourcePath: string,
): SkillFrontmatter {
  const { meta } = parseFrontMatter(raw, sourcePath);

  const name = meta.name;
  if (typeof name !== "string" || name.length === 0) {
    throw new ContextError(
      "AICTX_SKILL_FRONTMATTER_INVALID",
      `Skill name is required in ${sourcePath}`,
    );
  }
  if (name.length > MAX_SKILL_NAME_LENGTH) {
    throw new ContextError(
      "AICTX_SKILL_NAME_INVALID",
      `Skill name '${name}' exceeds ${MAX_SKILL_NAME_LENGTH} chars (${sourcePath})`,
    );
  }
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new ContextError(
      "AICTX_SKILL_NAME_INVALID",
      `Skill '${name}' has invalid name pattern in ${sourcePath} (must be [a-z0-9-], no leading/trailing/consecutive hyphens)`,
    );
  }
  if (name !== expectedName) {
    throw new ContextError(
      "AICTX_SKILL_NAME_INVALID",
      `Skill name '${name}' does not match directory '${expectedName}' in ${sourcePath}`,
    );
  }

  const description = meta.description;
  if (typeof description !== "string" || description.length === 0) {
    throw new ContextError(
      "AICTX_SKILL_FRONTMATTER_INVALID",
      `Skill description is required in ${sourcePath}`,
    );
  }
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new ContextError(
      "AICTX_SKILL_FRONTMATTER_INVALID",
      `Skill description exceeds ${MAX_DESCRIPTION_LENGTH} chars in ${sourcePath}`,
    );
  }

  let scope: string[] | undefined;
  if (meta.scope !== undefined) {
    if (!Array.isArray(meta.scope)) {
      throw new ContextError(
        "AICTX_SKILL_FRONTMATTER_INVALID",
        `Skill scope must be an array in ${sourcePath}`,
      );
    }
    for (const entry of meta.scope) {
      if (typeof entry !== "string") {
        throw new ContextError(
          "AICTX_SKILL_FRONTMATTER_INVALID",
          `Skill scope entries must be strings in ${sourcePath}`,
        );
      }
    }
    scope = meta.scope as string[];
  }

  const agents = parseAgentList(meta.agents, "agents", sourcePath);
  const excludeAgents = parseAgentList(
    meta.excludeAgents,
    "excludeAgents",
    sourcePath,
  );
  if (agents !== undefined && excludeAgents !== undefined) {
    throw new ContextError(
      "AICTX_SKILL_FRONTMATTER_INVALID",
      `Skill declares both agents and excludeAgents in ${sourcePath}; use one or the other`,
    );
  }
  if (agents !== undefined && agents.length === 0) {
    throw new ContextError(
      "AICTX_SKILL_FRONTMATTER_INVALID",
      `Skill agents whitelist is empty in ${sourcePath}; it would emit nowhere. Remove the field to emit to all agents.`,
    );
  }

  return {
    ...(meta as Record<string, unknown>),
    name,
    description,
    scope,
    agents,
    excludeAgents,
  } as SkillFrontmatter;
}

function parseAgentList(
  value: unknown,
  field: "agents" | "excludeAgents",
  sourcePath: string,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new ContextError(
      "AICTX_SKILL_FRONTMATTER_INVALID",
      `Skill ${field} must be an array in ${sourcePath}`,
    );
  }
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new ContextError(
        "AICTX_SKILL_FRONTMATTER_INVALID",
        `Skill ${field} entries must be non-empty strings in ${sourcePath}`,
      );
    }
  }
  return value as string[];
}

/**
 * Agent ID for a mirror path: first path segment minus its leading dot.
 * ".claude/skills" → "claude", ".agents/skills" → "agents", ".cursor/skills" → "cursor".
 */
export function mirrorAgentId(mirrorPath: string): string {
  const first =
    toPosix(mirrorPath).replace(/^\.\//, "").split("/")[0] ?? mirrorPath;
  return first.replace(/^\./, "");
}

export function discoverSkills(cwd: string, sourceDir: string): SkillSource[] {
  const absSourceDir = path.isAbsolute(sourceDir)
    ? sourceDir
    : path.join(cwd, sourceDir);
  if (!fs.existsSync(absSourceDir)) {
    return [];
  }

  const entries = fs.readdirSync(absSourceDir, { withFileTypes: true });
  const results: SkillSource[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".")) continue;

    const dir = path.join(absSourceDir, entry.name);
    const skillMdPath = path.join(dir, "SKILL.md");
    if (!fs.existsSync(skillMdPath)) {
      throw new ContextError(
        "AICTX_SKILL_MISSING_FILE",
        `SKILL.md not found in ${dir}`,
      );
    }

    const raw = readUtf8(skillMdPath);
    const frontmatter = parseSkillFrontmatter(raw, entry.name, skillMdPath);

    results.push({ name: entry.name, dir, skillMdPath, frontmatter });
  }

  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

export function computeSymlinkTarget(
  mirrorPath: string,
  sourcePath: string,
): string {
  const relative = path.relative(path.dirname(mirrorPath), sourcePath);
  return toPosix(relative);
}

export function computeDirDigest(dir: string): string {
  const hash = crypto.createHash("sha256");
  const relFiles: string[] = [];

  function walk(current: string, relPrefix: string): void {
    const entries = fs
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (relPath === COPY_MIRROR_MARKER_FILE) continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(abs, relPath);
      } else if (entry.isFile()) {
        relFiles.push(relPath);
      }
    }
  }

  walk(dir, "");
  relFiles.sort((a, b) => a.localeCompare(b));
  for (const relPath of relFiles) {
    hash.update(relPath);
    hash.update("\0");
    hash.update(fs.readFileSync(path.join(dir, relPath)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function readCopyMirrorMarker(mirrorPath: string): CopyMirrorMarker | null {
  if (isSymlink(mirrorPath)) return null;
  const markerPath = path.join(mirrorPath, COPY_MIRROR_MARKER_FILE);
  if (!fs.existsSync(markerPath)) return null;
  try {
    return parseCopyMirrorMarker(readUtf8(markerPath));
  } catch {
    return null;
  }
}

function parseCopyMirrorMarker(raw: string): CopyMirrorMarker | null {
  try {
    const parsed = JSON.parse(raw) as Partial<CopyMirrorMarker>;
    if (
      parsed.generatedBy === "ai-context-kit" &&
      typeof parsed.source === "string" &&
      typeof parsed.digest === "string"
    ) {
      return parsed as CopyMirrorMarker;
    }
    return null;
  } catch {
    return null;
  }
}

function expectedCopyMarkerSource(
  sourceDir: string,
  mirrorPath: string,
  repoRoot?: string,
): string {
  return toPosix(
    repoRoot
      ? path.relative(repoRoot, sourceDir)
      : path.relative(path.dirname(mirrorPath), sourceDir),
  );
}

export function isCopyMirrorCurrent(
  sourceDir: string,
  mirrorPath: string,
  repoRoot?: string,
): boolean {
  const marker = readCopyMirrorMarker(mirrorPath);
  if (!marker) return false;
  const expectedSource = expectedCopyMarkerSource(sourceDir, mirrorPath, repoRoot);
  if (marker.source !== expectedSource) return false;
  const sourceDigest = computeDirDigest(sourceDir);
  if (marker.digest !== sourceDigest) return false;
  return computeDirDigest(mirrorPath) === sourceDigest;
}

function symlinkMatchesSource(
  mirrorPath: string,
  sourceDir: string,
  actualTarget: string | null,
): boolean {
  if (actualTarget === null) return false;
  const expectedTarget = computeSymlinkTarget(mirrorPath, sourceDir);
  if (actualTarget === expectedTarget) return true;
  if (process.platform === "win32") {
    return (
      path.resolve(path.dirname(mirrorPath), actualTarget) ===
      path.resolve(sourceDir)
    );
  }
  return false;
}

function createRawSymlink(
  sourceDir: string,
  linkPath: string,
  expectedTarget: string,
): void {
  if (process.platform === "win32") {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    try {
      fs.symlinkSync(expectedTarget, linkPath, "dir");
    } catch {
      fs.symlinkSync(path.resolve(sourceDir), linkPath, "junction");
    }
    return;
  }

  createSymlink(expectedTarget, linkPath);
}

/**
 * Create or update a symlink mirror. Returns `true` when the mirror was created or
 * updated, and `false` when an up-to-date symlink already existed.
 */
export function createMirrorSymlink(
  sourceDir: string,
  mirrorPath: string,
): boolean {
  const expectedTarget = computeSymlinkTarget(mirrorPath, sourceDir);

  if (fs.existsSync(mirrorPath) || isSymlink(mirrorPath)) {
    if (isSymlink(mirrorPath)) {
      const current = readSymlink(mirrorPath);
      if (symlinkMatchesSource(mirrorPath, sourceDir, current)) {
        return false; // idempotent
      }
      removeSymlink(mirrorPath);
    } else if (readCopyMirrorMarker(mirrorPath) !== null) {
      // Upgrading a kit-managed copy-fallback mirror back to a symlink:
      // verify symlink creation via a temp sibling BEFORE removing/swapping the
      // existing copy mirror so OS EPERM/EACCES leaves the copy mirror intact
      // for idempotent copy-fallback.
      const parentDir = path.dirname(mirrorPath);
      const baseName = path.basename(mirrorPath);
      const nonce = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
      const tempLink = path.join(parentDir, `.${baseName}.${SWAP_LINK_TAG}-${nonce}`);
      const backupDir = path.join(parentDir, `.${baseName}.${SWAP_BACKUP_TAG}-${nonce}`);

      try {
        createRawSymlink(sourceDir, tempLink, expectedTarget);
      } catch (err) {
        if (isSymlink(tempLink)) {
          try {
            removeSymlink(tempLink);
          } catch {
            // ignore cleanup error
          }
        }
        throw err;
      }

      let movedToBackup = false;
      try {
        fs.renameSync(mirrorPath, backupDir);
        movedToBackup = true;
        fs.renameSync(tempLink, mirrorPath);
      } catch (swapErr) {
        if (isSymlink(tempLink)) {
          try {
            removeSymlink(tempLink);
          } catch {
            // ignore cleanup error
          }
        }
        if (movedToBackup && !fs.existsSync(mirrorPath) && fs.existsSync(backupDir)) {
          try {
            fs.renameSync(backupDir, mirrorPath);
          } catch {
            // ignore rollback error
          }
        }
        throw swapErr;
      }

      // The new symlink is already live, so a failed backup removal must not escape:
      // applySkillMirrors would treat it as a symlink failure and replace the link
      // with a copy. Builds retry and report leftovers via removeStaleSwapArtifacts.
      try {
        removeManagedBackupDir(backupDir);
      } catch {
        // reported by removeStaleSwapArtifacts
      }
      return true;
    } else {
      throw new ContextError(
        "AICTX_SKILL_MIRROR_CONFLICT",
        `Cannot create skill mirror at ${mirrorPath}: a real file or directory exists there. Either delete it or move skill source elsewhere.`,
      );
    }
  }

  createRawSymlink(sourceDir, mirrorPath, expectedTarget);
  return true;
}

/**
 * Create or refresh a copy-fallback mirror without mutating SKILL.md (preserving
 * byte-identical YAML frontmatter). Tracks kit ownership and freshness via a
 * `.ai-context-mirror.json` sidecar file. Returns `true` when written, `false` if current.
 */
export function createMirrorCopy(
  sourceDir: string,
  mirrorPath: string,
  repoRoot?: string,
): boolean {
  if (isSymlink(mirrorPath)) {
    removeSymlink(mirrorPath);
  } else if (fs.existsSync(mirrorPath)) {
    if (readCopyMirrorMarker(mirrorPath) !== null) {
      if (isCopyMirrorCurrent(sourceDir, mirrorPath, repoRoot)) {
        return false;
      }
      fs.rmSync(mirrorPath, { recursive: true, force: true });
    } else {
      throw new ContextError(
        "AICTX_SKILL_MIRROR_CONFLICT",
        `Cannot create skill mirror at ${mirrorPath}: a real file or directory exists there. Either delete it or move skill source elsewhere.`,
      );
    }
  }

  copyDirRecursive(sourceDir, mirrorPath);
  restoreExecBits(mirrorPath);

  const marker: CopyMirrorMarker = {
    generatedBy: "ai-context-kit",
    source: expectedCopyMarkerSource(sourceDir, mirrorPath, repoRoot),
    digest: computeDirDigest(sourceDir),
  };
  writeUtf8(
    path.join(mirrorPath, COPY_MIRROR_MARKER_FILE),
    JSON.stringify(marker, null, 2) + "\n",
  );
  return true;
}

export type SkillMirrorInspectionStatus =
  | "ok-symlink"
  | "ok-copy"
  | "missing"
  | "wrong-target"
  | "stale-copy"
  | "conflict";

export interface SkillMirrorInspection {
  plan: SkillMirrorPlan;
  relPath: string;
  status: SkillMirrorInspectionStatus;
  actualTarget?: string;
  expectedTarget: string;
}

export function inspectSkillMirror(
  cwd: string,
  plan: SkillMirrorPlan,
): SkillMirrorInspection {
  const relPath = toPosix(path.relative(cwd, plan.mirror));
  const expectedTarget = computeSymlinkTarget(plan.mirror, plan.source);

  if (isSymlink(plan.mirror)) {
    const actualTarget = readSymlink(plan.mirror) ?? "";
    if (
      symlinkMatchesSource(plan.mirror, plan.source, actualTarget) &&
      fs.existsSync(plan.mirror)
    ) {
      return { plan, relPath, status: "ok-symlink", actualTarget, expectedTarget };
    }
    return { plan, relPath, status: "wrong-target", actualTarget, expectedTarget };
  }

  if (!fs.existsSync(plan.mirror)) {
    return { plan, relPath, status: "missing", expectedTarget };
  }

  if (readCopyMirrorMarker(plan.mirror) !== null) {
    const current = isCopyMirrorCurrent(plan.source, plan.mirror, cwd);
    return {
      plan,
      relPath,
      status: current ? "ok-copy" : "stale-copy",
      expectedTarget,
    };
  }

  return { plan, relPath, status: "conflict", expectedTarget };
}

export function inspectSkillMirrors(
  cwd: string,
  plans: SkillMirrorPlan[],
): SkillMirrorInspection[] {
  return plans.map((plan) => inspectSkillMirror(cwd, plan));
}

export function planSkillMirrors(
  repoRoot: string,
  manifest: Manifest,
  skills: SkillSource[],
): SkillMirrorPlan[] {
  if (!manifest.skills) return [];

  const targetIds = Object.keys(manifest.targets);
  const scopeTargets = Object.fromEntries(
    Object.entries(manifest.targets)
      .filter(([id]) => id !== "root")
      .map(([id, agentsPath]) => [
        id,
        path.posix.dirname(agentsPath.split(path.sep).join("/")),
      ]),
  );

  const agentIds = manifest.skills.mirrors.map((m) => mirrorAgentId(m));

  const plans: SkillMirrorPlan[] = [];

  for (const skill of skills) {
    const { agents, excludeAgents } = skill.frontmatter;
    for (const id of [...(agents ?? []), ...(excludeAgents ?? [])]) {
      if (!agentIds.includes(id)) {
        throw new ContextError(
          "AICTX_SKILL_AGENT_UNKNOWN",
          `Skill '${skill.name}' references unknown agent '${id}'; known agents from manifest mirrors: ${agentIds.join(", ")}`,
        );
      }
    }
    const mirrors = manifest.skills.mirrors.filter((m) => {
      const id = mirrorAgentId(m);
      if (agents !== undefined) return agents.includes(id);
      if (excludeAgents !== undefined) return !excludeAgents.includes(id);
      return true;
    });

    const scope = skill.frontmatter.scope ?? [];
    const explicitWildcard = scope.includes("*");
    const scopeIds = explicitWildcard
      ? targetIds.filter((id) => id !== "root")
      : scope;

    for (const scopeId of scopeIds) {
      if (scopeId === "*") continue;
      if (scopeId === "root") {
        throw new ContextError(
          "AICTX_SKILL_SCOPE_UNKNOWN",
          `Skill '${skill.name}' uses 'root' in scope; the implicit root emission is already enabled by omitting scope. Either remove 'root' or use scope: ["*"] for root + all scopes.`,
        );
      }
      if (!targetIds.includes(scopeId)) {
        throw new ContextError(
          "AICTX_SKILL_SCOPE_UNKNOWN",
          `Skill '${skill.name}' references undefined scope '${scopeId}'`,
        );
      }
    }

    const emissionRoots: string[] = [];
    if (scope.length === 0 || explicitWildcard) {
      emissionRoots.push(repoRoot);
    }
    if (explicitWildcard) {
      for (const id of targetIds) {
        if (id === "root") continue;
        emissionRoots.push(path.join(repoRoot, scopeTargets[id]!));
      }
    } else {
      for (const id of scope) {
        if (id === "*") continue;
        emissionRoots.push(path.join(repoRoot, scopeTargets[id]!));
      }
    }

    for (const root of emissionRoots) {
      for (const mirror of mirrors) {
        plans.push({
          source: skill.dir,
          mirror: path.join(root, mirror, skill.name),
          mode: "symlink",
        });
      }
    }
  }

  return plans;
}

export interface ApplyMirrorOptions {
  forceCopy?: boolean;
  repoRoot?: string;
}

export interface ApplyMirrorResult {
  written: SkillMirrorPlan[];
  unchanged: SkillMirrorPlan[];
  fallbackToCopy: SkillMirrorPlan[];
  failed: { plan: SkillMirrorPlan; reason: string; error?: unknown }[];
}

export function applySkillMirrors(
  plans: SkillMirrorPlan[],
  options: ApplyMirrorOptions = {},
): ApplyMirrorResult {
  const written: SkillMirrorPlan[] = [];
  const unchanged: SkillMirrorPlan[] = [];
  const fallbackToCopy: SkillMirrorPlan[] = [];
  const failed: { plan: SkillMirrorPlan; reason: string; error?: unknown }[] = [];

  const forceFallback =
    options.forceCopy === true ||
    process.env.AI_CONTEXT_FORCE_COPY_FALLBACK === "1";

  for (const plan of plans) {
    try {
      if (forceFallback) {
        const changed = createMirrorCopy(plan.source, plan.mirror, options.repoRoot);
        if (changed) {
          fallbackToCopy.push({ ...plan, mode: "copy" });
        } else {
          unchanged.push({ ...plan, mode: "copy" });
        }
        continue;
      }

      try {
        const changed = createMirrorSymlink(plan.source, plan.mirror);
        if (changed) {
          written.push(plan);
        } else {
          unchanged.push(plan);
        }
      } catch (error) {
        if (
          error instanceof ContextError &&
          error.code === "AICTX_SKILL_MIRROR_CONFLICT"
        ) {
          throw error;
        }
        const changed = createMirrorCopy(plan.source, plan.mirror, options.repoRoot);
        if (changed) {
          fallbackToCopy.push({ ...plan, mode: "copy" });
        } else {
          unchanged.push({ ...plan, mode: "copy" });
        }
      }
    } catch (error) {
      const reason =
        error instanceof ContextError
          ? `[${error.code}] ${error.message}`
          : String(error);
      failed.push({ plan, reason, error });
    }
  }

  return { written, unchanged, fallbackToCopy, failed };
}

export function getSkillMirrorBases(repoRoot: string, manifest: Manifest): string[] {
  if (!manifest.skills) return [];
  const mirrorBases: string[] = [];
  for (const m of manifest.skills.mirrors) {
    mirrorBases.push(path.join(repoRoot, m));
  }
  for (const [id, agentsPath] of Object.entries(manifest.targets)) {
    if (id === "root") continue;
    const scopeRoot = path.join(repoRoot, path.dirname(agentsPath));
    for (const m of manifest.skills.mirrors) {
      mirrorBases.push(path.join(scopeRoot, m));
    }
  }
  return mirrorBases;
}

export function removeSkillMirrorEntry(mirrorPath: string): void {
  if (isSymlink(mirrorPath)) {
    fs.unlinkSync(mirrorPath);
  } else if (readCopyMirrorMarker(mirrorPath) !== null) {
    fs.rmSync(mirrorPath, { recursive: true, force: true });
  }
}

/**
 * Remove a mirror backup so that an interruption never loses proof of kit ownership:
 * the marker goes last, and the directory itself only via a non-recursive rmdir.
 * A failure therefore leaves either a directory that still holds its marker or an
 * empty one, and inspectSwapArtifact recognizes both on the next build.
 */
function removeManagedBackupDir(backupDir: string): void {
  if (readCopyMirrorMarker(backupDir) !== null) {
    for (const name of fs.readdirSync(backupDir)) {
      if (name === COPY_MIRROR_MARKER_FILE) continue;
      fs.rmSync(path.join(backupDir, name), { recursive: true, force: true });
    }
    fs.rmSync(path.join(backupDir, COPY_MIRROR_MARKER_FILE), { force: true });
  }
  fs.rmdirSync(backupDir);
}

/**
 * True when an entry is named like a mirror swap leftover. Skill names cannot start
 * with a dot, so such an entry is never a skill mirror. The name alone does not prove
 * the kit created it; use inspectSwapArtifact before removing anything.
 */
export function hasSwapArtifactName(name: string): boolean {
  return SWAP_ARTIFACT_PATTERN.test(name);
}

export interface SwapArtifact {
  path: string;
  /**
   * `owned`: provably left behind by the kit, so it may be removed.
   * `unreadable`: ownership could not be checked (e.g. EBUSY), so it must be kept, but
   * its contents must not be read either.
   */
  state: "owned" | "unreadable";
  /** Why an `unreadable` artifact could not be checked. */
  reason?: string;
}

/**
 * Resolve a path the way the OS does. Plain fs.realpathSync collapses `..` in a link
 * target as text before it follows symlinks, so `alias/../x` can give the wrong place.
 */
function realpathNative(p: string): string {
  return fs.realpathSync.native(p);
}

/** True when both paths exist and resolve to the same place on disk. */
function isSamePhysicalPath(a: string, b: string): boolean {
  try {
    if (realpathNative(a) !== realpathNative(b)) return false;
    const statA = fs.statSync(a, { bigint: true });
    const statB = fs.statSync(b, { bigint: true });
    // Some Windows file systems report no inode; the real paths have to do there.
    if (statA.ino === 0n || statB.ino === 0n) return true;
    return statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    return false;
  }
}

/**
 * Classify a temp link or backup directory that a copy-to-symlink mirror swap may have
 * left behind; null means it is user content. Beyond the name, a link must resolve to
 * its skill in `skillsRoot`, and a backup must hold that skill's copy marker or be empty
 * (see removeManagedBackupDir).
 */
function inspectSwapArtifact(fullPath: string, skillsRoot: string): SwapArtifact | null {
  const match = SWAP_ARTIFACT_PATTERN.exec(path.basename(fullPath));
  if (!match) return null;
  const skillName = match[1]!;
  if (!isValidSkillName(skillName)) return null;
  const owned: SwapArtifact = { path: fullPath, state: "owned" };

  if (match[2] === SWAP_LINK_TAG) {
    // Compare real paths: a mirror base can itself be a symlink, and then a relative
    // target does not point where it appears to.
    return isSymlink(fullPath) && isSamePhysicalPath(path.join(skillsRoot, skillName), fullPath)
      ? owned
      : null;
  }

  try {
    if (!fs.lstatSync(fullPath).isDirectory()) return null;
    let raw: string;
    try {
      raw = readUtf8(path.join(fullPath, COPY_MIRROR_MARKER_FILE));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return fs.readdirSync(fullPath).length === 0 ? owned : null;
    }
    const marker = parseCopyMirrorMarker(raw);
    return marker !== null && path.posix.basename(marker.source) === skillName ? owned : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Gone in the meantime, or the "marker" is a directory and so not a kit marker.
    if (code === "ENOENT" || code === "EISDIR") return null;
    return {
      path: fullPath,
      state: "unreadable",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function findStaleSwapArtifacts(
  repoRoot: string,
  manifest: Manifest,
): SwapArtifact[] {
  if (!manifest.skills) return [];
  const skillsRoot = path.resolve(repoRoot, manifest.skills.source);
  const artifacts = new Map<string, SwapArtifact>();
  for (const base of getSkillMirrorBases(repoRoot, manifest)) {
    if (!fs.existsSync(base)) continue;
    for (const name of fs.readdirSync(base)) {
      const artifact = inspectSwapArtifact(path.join(base, name), skillsRoot);
      if (artifact) artifacts.set(artifact.path, artifact);
    }
  }
  return [...artifacts.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * Directories that content scans under `repoRoot` must skip, because mirror swap
 * leftovers may be locked. A mirror base can be a symlink to another directory in the
 * repo, where a scan finds the same leftover under its physical path, so both are listed.
 */
export function swapArtifactExclusions(repoRoot: string, manifest: Manifest): string[] {
  const excluded = new Set<string>();
  for (const { path: artifact } of findStaleSwapArtifacts(repoRoot, manifest)) {
    excluded.add(artifact);
    try {
      // Resolve the parent only: a temp link itself resolves to the live skill source.
      const physical = path.join(
        realpathNative(path.dirname(artifact)),
        path.basename(artifact),
      );
      const relative = path.relative(realpathNative(repoRoot), physical);
      if (relative.split(path.sep)[0] === ".." || path.isAbsolute(relative)) continue;
      excluded.add(physical);
      // Scans build their paths from `repoRoot`, which may be a symlink too.
      excluded.add(path.join(repoRoot, relative));
    } catch {
      // The mirror base cannot be resolved; the configured path is still excluded.
    }
  }
  return [...excluded];
}

/**
 * Best-effort removal of mirror swap leftovers. Never throws on a removal failure
 * (e.g. EBUSY from a locked file); the artifact is returned in `failed` instead.
 * Leftovers whose ownership could not be checked are kept and returned in `unreadable`.
 */
export function removeStaleSwapArtifacts(
  repoRoot: string,
  manifest: Manifest,
): {
  removed: string[];
  failed: { path: string; reason: string }[];
  unreadable: SwapArtifact[];
} {
  const removed: string[] = [];
  const failed: { path: string; reason: string }[] = [];
  const unreadable: SwapArtifact[] = [];
  for (const artifact of findStaleSwapArtifacts(repoRoot, manifest)) {
    if (artifact.state === "unreadable") {
      unreadable.push(artifact);
      continue;
    }
    try {
      if (isSymlink(artifact.path)) {
        fs.unlinkSync(artifact.path);
      } else {
        removeManagedBackupDir(artifact.path);
      }
      removed.push(artifact.path);
    } catch (error) {
      // Already gone, e.g. two mirror bases resolve to the same directory.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      failed.push({
        path: artifact.path,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { removed, failed, unreadable };
}

export function findOrphanedSkillMirrors(
  repoRoot: string,
  manifest: Manifest,
  activeSkillNames: string[],
  plannedMirrors?: string[],
): string[] {
  if (!manifest.skills) return [];

  const active = new Set(activeSkillNames);
  const planned =
    plannedMirrors === undefined ? undefined : new Set(plannedMirrors);
  const orphans: string[] = [];

  for (const base of getSkillMirrorBases(repoRoot, manifest)) {
    if (!fs.existsSync(base)) continue;
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      const full = path.join(base, entry.name);
      // Never a mirror: either a swap leftover (see removeStaleSwapArtifacts) or user content.
      if (hasSwapArtifactName(entry.name)) continue;
      const isManagedMirror = isSymlink(full) || readCopyMirrorMarker(full) !== null;
      if (!isManagedMirror) continue;
      // Plan-aware: a mirror whose exact path is not planned is orphaned even when
      // its skill still exists (e.g. it was excluded via an agents/excludeAgents filter).
      const orphaned =
        planned !== undefined ? !planned.has(full) : !active.has(entry.name);
      if (orphaned) {
        orphans.push(full);
      }
    }
  }

  return orphans.sort();
}

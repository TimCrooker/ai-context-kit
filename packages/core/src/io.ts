import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { toPosix } from "./path-utils.js";

const FALLBACK_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "coverage",
  ".turbo",
  ".next",
  ".expo",
  ".idea",
  ".vscode"
]);

export function readUtf8(filePath: string): string {
  return fs.readFileSync(filePath, "utf8");
}

export function exists(filePath: string): boolean {
  return fs.existsSync(filePath);
}

export function ensureDirForFile(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

export function writeUtf8(filePath: string, content: string): void {
  ensureDirForFile(filePath);
  fs.writeFileSync(filePath, content, "utf8");
}

export function removeFile(filePath: string): void {
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

export function walkFiles(
  root: string,
  skipDirs: Set<string>,
  excludedDirs: readonly string[] = [],
): string[] {
  const excluded = new Set(excludedDirs);
  const collected: string[] = [];

  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name) || excluded.has(abs)) {
          continue;
        }
        walk(abs);
        continue;
      }
      if (entry.isFile()) {
        collected.push(abs);
      }
    }
  }

  walk(root);
  return collected;
}

/**
 * Repo-relative Markdown files under `cwd`. Nothing inside `excludedDirs` (paths built
 * from `cwd`) is listed, and the non-Git walk never opens those directories.
 */
export function projectMarkdownFiles(
  cwd: string,
  excludedDirs: readonly string[] = [],
): string[] {
  const gitOptions = { cwd, encoding: "utf8" as const, env: { ...process.env, LC_ALL: "C" } };
  const probe = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], gitOptions);
  if (probe.error && (probe.error as NodeJS.ErrnoException).code !== "ENOENT") {
    throw probe.error;
  }
  if (probe.status === 0 && probe.stdout.trim() === "true") {
    const files = execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.md"],
      { ...gitOptions, maxBuffer: Infinity }
    );
    return [...new Set(files.split("\0").filter(Boolean))].filter((file) => {
      const abs = path.join(cwd, file);
      if (excludedDirs.some((dir) => abs.startsWith(dir + path.sep))) return false;
      return fs.lstatSync(abs, { throwIfNoEntry: false })?.isFile();
    });
  }
  if (!probe.error && probe.status !== 0 && !probe.stderr.includes("not a git repository")) {
    throw new Error(probe.stderr.trim() || "Could not determine the Git work tree.");
  }

  return walkFiles(cwd, FALLBACK_SKIP_DIRS, excludedDirs)
    .filter((file) => file.endsWith(".md"))
    .map((file) => toPosix(path.relative(cwd, file)));
}

export function symlinkExists(linkPath: string): boolean {
  try {
    fs.lstatSync(linkPath);
    return true;
  } catch {
    return false;
  }
}

export function readSymlink(linkPath: string): string | null {
  try {
    return fs.readlinkSync(linkPath);
  } catch {
    return null;
  }
}

export function isSymlink(linkPath: string): boolean {
  try {
    return fs.lstatSync(linkPath).isSymbolicLink();
  } catch {
    return false;
  }
}

export function createSymlink(target: string, linkPath: string): void {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath, "dir");
}

export function removeSymlink(linkPath: string): void {
  if (isSymlink(linkPath)) {
    fs.unlinkSync(linkPath);
  }
}

export function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      const mode = fs.statSync(srcPath).mode;
      fs.chmodSync(destPath, mode);
    }
  }
}

export function restoreExecBits(dir: string): void {
  const EXEC_EXT = new Set([".sh", ".bash", ".zsh", ".py", ".rb"]);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      restoreExecBits(full);
    } else if (entry.isFile() && EXEC_EXT.has(path.extname(entry.name))) {
      const mode = fs.statSync(full).mode;
      fs.chmodSync(full, mode | 0o111);
    }
  }
}

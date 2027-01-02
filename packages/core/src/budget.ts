import fs from "node:fs";
import path from "node:path";
import { projectMarkdownFiles } from "./io.js";
import {
  CODEX_CONFIG_PATH,
  parseTopLevelProjectDocMaxBytes,
} from "./codex-config.js";
import { toPosix } from "./path-utils.js";
import type { BudgetChainEntry, BudgetReport, BudgetSummary } from "./types.js";

export function parseProjectDocMaxBytes(cwd: string): number | null {
  const configPath = path.join(cwd, CODEX_CONFIG_PATH);
  if (!fs.existsSync(configPath)) {
    return null;
  }
  const content = fs.readFileSync(configPath, "utf8");
  return parseTopLevelProjectDocMaxBytes(content);
}

/**
 * Compute cumulative UTF-8 byte length along the directory chain from repo root
 * down to `relDir`. At each directory level, `<DOC>.override.md` replaces
 * `<DOC>.md` (matching Codex/Claude override semantics) rather than double-counting both.
 */
function computeChainBytes(
  sizes: ReadonlyMap<string, number>,
  relDir: string,
  docName: "AGENTS" | "CLAUDE",
): number {
  let total = 0;

  function addDirLevel(prefix: string): void {
    const overridePath = prefix
      ? `${prefix}/${docName}.override.md`
      : `${docName}.override.md`;
    const normalPath = prefix ? `${prefix}/${docName}.md` : `${docName}.md`;
    const overrideSize = sizes.get(overridePath);
    if (overrideSize !== undefined) {
      total += overrideSize;
    } else {
      total += sizes.get(normalPath) ?? 0;
    }
  }

  addDirLevel("");

  if (relDir !== ".") {
    const parts = relDir.split("/");
    let prefix = "";
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      addDirLevel(prefix);
    }
  }

  return total;
}

function collectDocSizes(
  cwd: string,
  files: string[],
  docName: "AGENTS" | "CLAUDE",
  pendingOutputs?: ReadonlyArray<{ path: string; content: string }>,
): { sizes: Map<string, number>; scopeDirs: Set<string> } {
  const sizes = new Map<string, number>();
  const scopeDirs = new Set<string>();
  const normalName = `${docName}.md`;
  const overrideName = `${docName}.override.md`;

  for (const file of files) {
    const norm = toPosix(file);
    const name = path.posix.basename(norm);
    if (name === normalName || name === overrideName) {
      sizes.set(norm, fs.readFileSync(path.join(cwd, norm)).length);
      scopeDirs.add(path.posix.dirname(norm));
    }
  }

  if (pendingOutputs) {
    for (const out of pendingOutputs) {
      const norm = toPosix(out.path);
      const name = path.posix.basename(norm);
      if (name === normalName || name === overrideName) {
        sizes.set(norm, Buffer.byteLength(out.content, "utf8"));
        scopeDirs.add(path.posix.dirname(norm));
      }
    }
  }

  return { sizes, scopeDirs };
}

function summarize(
  cwd: string,
  files: string[],
  docName: "AGENTS" | "CLAUDE",
  maxBytes: number,
  pendingOutputs?: ReadonlyArray<{ path: string; content: string }>,
): BudgetSummary {
  const { sizes, scopeDirs } = collectDocSizes(cwd, files, docName, pendingOutputs);
  const chains: BudgetChainEntry[] = [...scopeDirs]
    .sort((a, b) => a.localeCompare(b))
    .map((directory) => ({
      directory,
      totalBytes: computeChainBytes(sizes, directory, docName),
    }));

  const worst = chains.reduce(
    (currentWorst, chain) =>
      chain.totalBytes > currentWorst.totalBytes ? chain : currentWorst,
    { directory: ".", totalBytes: 0 },
  );

  const violations = chains.filter((entry) => entry.totalBytes > maxBytes);

  return {
    docName,
    maxBytes,
    worst,
    violations,
  };
}

export function computeMaxDocChainBytes(
  cwd: string,
  docName: "AGENTS" | "CLAUDE",
  pendingOutputs?: ReadonlyArray<{ path: string; content: string }>,
  excludedPaths?: ReadonlySet<string>,
  excludedDirs?: readonly string[],
): number {
  const files = projectMarkdownFiles(cwd, excludedDirs).filter(
    (file) => !excludedPaths?.has(toPosix(file)),
  );
  const summary = summarize(cwd, files, docName, Number.MAX_SAFE_INTEGER, pendingOutputs);
  return summary.worst.totalBytes;
}

export interface DocChainBudgetOptions {
  /** Legacy uniform limit applied to both AGENTS and CLAUDE when explicit per-doc limits are not given. */
  maxBytes?: number;
  /** Explicit limit for AGENTS chains (defaults to maxBytes or .codex/config.toml project_doc_max_bytes). */
  codexMaxBytes?: number | null;
  /** Explicit limit for CLAUDE chains (defaults to maxBytes if set, else omitted). */
  claudeMaxBytes?: number | null;
  /** Directories under cwd whose docs are neither read nor counted. */
  excludedDirs?: readonly string[];
}

export function computeDocChainBudget(
  cwd: string,
  options?: DocChainBudgetOptions,
): BudgetReport | null {
  const codexMax =
    options?.codexMaxBytes !== undefined
      ? options.codexMaxBytes
      : (options?.maxBytes ?? parseProjectDocMaxBytes(cwd));

  const claudeMax =
    options?.claudeMaxBytes !== undefined
      ? options.claudeMaxBytes
      : (options?.maxBytes ?? null);

  if (!codexMax && !claudeMax) {
    return null;
  }

  const files = projectMarkdownFiles(cwd, options?.excludedDirs);
  const entries: BudgetSummary[] = [];

  if (codexMax && codexMax > 0) {
    entries.push(summarize(cwd, files, "AGENTS", codexMax));
  }
  if (claudeMax && claudeMax > 0) {
    entries.push(summarize(cwd, files, "CLAUDE", claudeMax));
  }

  return entries.length > 0 ? { entries } : null;
}

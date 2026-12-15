import fs from "node:fs";
import path from "node:path";
import { projectMarkdownFiles } from "./io.js";
import type { BudgetChainEntry, BudgetReport, BudgetSummary } from "./types.js";

function parseProjectDocMaxBytes(cwd: string): number | null {
  const configPath = path.join(cwd, ".codex/config.toml");
  if (!fs.existsSync(configPath)) {
    return null;
  }
  const content = fs.readFileSync(configPath, "utf8");
  const match = content.match(/^\s*project_doc_max_bytes\s*=\s*(\d+)\s*$/m);
  if (!match) {
    return null;
  }
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function computeChainBytes(
  sizes: ReadonlyMap<string, number>,
  relDir: string,
  docName: "AGENTS" | "CLAUDE"
): number {
  let total = 0;

  function addIfPresent(relPath: string): void {
    total += sizes.get(relPath) ?? 0;
  }

  addIfPresent(`${docName}.override.md`);
  addIfPresent(`${docName}.md`);

  if (relDir !== ".") {
    const parts = relDir.split("/");
    let prefix = "";
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      addIfPresent(`${prefix}/${docName}.override.md`);
      addIfPresent(`${prefix}/${docName}.md`);
    }
  }

  return total;
}

function summarize(
  cwd: string,
  files: string[],
  docName: "AGENTS" | "CLAUDE",
  maxBytes: number
): BudgetSummary {
  const sizes = new Map<string, number>();
  const scopeDirs = new Set<string>();
  for (const file of files) {
    const name = path.posix.basename(file);
    if (name === `${docName}.md` || name === `${docName}.override.md`) {
      sizes.set(file, fs.readFileSync(path.join(cwd, file)).length);
      scopeDirs.add(path.posix.dirname(file));
    }
  }
  const chains: BudgetChainEntry[] = [...scopeDirs]
    .sort((a, b) => a.localeCompare(b))
    .map((directory) => ({
      directory,
      totalBytes: computeChainBytes(sizes, directory, docName)
    }));

  const worst = chains.reduce(
    (currentWorst, chain) => (chain.totalBytes > currentWorst.totalBytes ? chain : currentWorst),
    { directory: ".", totalBytes: 0 }
  );

  const violations = chains.filter((entry) => entry.totalBytes > maxBytes);

  return {
    docName,
    maxBytes,
    worst,
    violations
  };
}

export function computeDocChainBudget(
  cwd: string,
  options?: { maxBytes?: number }
): BudgetReport | null {
  const maxBytes = options?.maxBytes ?? parseProjectDocMaxBytes(cwd);
  if (!maxBytes) {
    return null;
  }

  const files = projectMarkdownFiles(cwd);
  return {
    entries: [summarize(cwd, files, "AGENTS", maxBytes), summarize(cwd, files, "CLAUDE", maxBytes)]
  };
}

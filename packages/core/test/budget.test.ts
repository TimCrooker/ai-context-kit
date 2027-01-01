import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeDocChainBudget, parseProjectDocMaxBytes } from "../src/budget.js";
import { buildAll, doctor, verifyAll } from "../src/engine.js";
import { writeUtf8 } from "../src/io.js";

describe("accurate budgets and auto-sizing", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aickit-budget-"));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("replaces AGENTS.md with AGENTS.override.md at the same directory instead of double-counting", () => {
    writeUtf8(path.join(tmp, "AGENTS.md"), "a".repeat(100));
    writeUtf8(path.join(tmp, "AGENTS.override.md"), "b".repeat(40));
    writeUtf8(path.join(tmp, "apps/api/AGENTS.md"), "c".repeat(30));

    const report = computeDocChainBudget(tmp, { maxBytes: 1000 })!;
    const agents = report.entries.find((e) => e.docName === "AGENTS")!;
    // Root = 40 (override replaces 100), apps/api = 40 + 30 = 70 (NOT 100+40+30=170)
    expect(agents.worst).toEqual({ directory: "apps/api", totalBytes: 70 });
  });

  it("parses project_doc_max_bytes section-aware and ignores table keys", () => {
    writeUtf8(
      path.join(tmp, ".codex/config.toml"),
      "[features]\nproject_doc_max_bytes = 123\n",
    );
    expect(parseProjectDocMaxBytes(tmp)).toBeNull();

    writeUtf8(
      path.join(tmp, ".codex/config.toml"),
      "project_doc_max_bytes = 4096 # comment\n\n[features]\nproject_doc_max_bytes = 123\n",
    );
    expect(parseProjectDocMaxBytes(tmp)).toBe(4096);
  });

  it("separates Codex AGENTS budget from Claude CLAUDE budget", () => {
    writeUtf8(path.join(tmp, ".codex/config.toml"), "project_doc_max_bytes = 50\n");
    writeUtf8(path.join(tmp, "AGENTS.md"), "a".repeat(40));
    writeUtf8(path.join(tmp, "CLAUDE.md"), "b".repeat(200));

    // Codex-only budget does not fail on CLAUDE.md being larger than project_doc_max_bytes
    const codexOnly = computeDocChainBudget(tmp)!;
    expect(codexOnly.entries.map((e) => e.docName)).toEqual(["AGENTS"]);
    expect(codexOnly.entries[0]!.violations).toEqual([]);

    // Explicit claudeMaxBytes checks CLAUDE independently
    const both = computeDocChainBudget(tmp, { claudeMaxBytes: 100 })!;
    expect(both.entries.map((e) => e.docName)).toEqual(["AGENTS", "CLAUDE"]);
    expect(both.entries[1]!.violations).toEqual([{ directory: ".", totalBytes: 200 }]);
  });

  it("auto-sizes project_doc_max_bytes during build and verifies drift in verifyAll", () => {
    writeUtf8(
      path.join(tmp, ".ai/context/modules/010-overview.md"),
      "---\nid: overview\ntargets: [root]\norder: 10\n---\n\n# Overview\n\nHello.\n",
    );
    writeUtf8(path.join(tmp, ".ai/context/scopes.json"), JSON.stringify({ version: 1, scopes: [] }));
    writeUtf8(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md" },
        codex: { projectDocMaxBytes: "auto" },
      }),
    );

    buildAll(tmp);
    const exactBytes = fs.readFileSync(path.join(tmp, "AGENTS.md")).length;
    expect(parseProjectDocMaxBytes(tmp)).toBe(exactBytes);

    // Second build is idempotent
    expect(buildAll(tmp).upToDate).toBe(true);
    // verify passes even though CLAUDE.md is larger than AGENTS.md!
    expect(verifyAll(tmp, { strictCodexConfig: true }).ok).toBe(true);

    // Tampering with project_doc_max_bytes fails verify
    writeUtf8(path.join(tmp, ".codex/config.toml"), `project_doc_max_bytes = ${exactBytes + 500}\n`);
    const v = verifyAll(tmp, { strictCodexConfig: true });
    expect(v.ok).toBe(false);
    expect(v.errors.join("\n")).toMatch(/project_doc_max_bytes/);
  });

  it("enforces manifest.budgets in verifyAll and reports headroom warnings in doctor", () => {
    writeUtf8(
      path.join(tmp, ".ai/context/modules/010-overview.md"),
      "---\nid: overview\ntargets: [root]\norder: 10\n---\n\n# Overview\n\n" + "x".repeat(200) + "\n",
    );
    writeUtf8(path.join(tmp, ".ai/context/scopes.json"), JSON.stringify({ version: 1, scopes: [] }));
    writeUtf8(
      path.join(tmp, ".ai/skills/demo/SKILL.md"),
      "---\nname: demo\ndescription: A skill with enough frontmatter to test budget enforcement\n---\n\n# Demo\n",
    );
    writeUtf8(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md" },
        skills: { source: ".ai/skills", mirrors: [".agents/skills"] },
        budgets: {
          rootDocMaxBytes: 50,
          skillFrontmatterMaxBytes: 10,
        },
      }),
    );

    buildAll(tmp);
    const v = verifyAll(tmp);
    expect(v.ok).toBe(false);
    expect(v.errors.join("\n")).toMatch(/Root doc budget exceeded/);
    expect(v.errors.join("\n")).toMatch(/Skill frontmatter budget exceeded/);

    // Now set budget just above actual size so doctor reports headroom warning (>= 80%)
    const agentsBytes = fs.readFileSync(path.join(tmp, "AGENTS.md")).length;
    writeUtf8(path.join(tmp, ".codex/config.toml"), `project_doc_max_bytes = ${Math.ceil(agentsBytes / 0.9)}\n`);
    writeUtf8(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md" },
        skills: { source: ".ai/skills", mirrors: [".agents/skills"] },
        doctor: { budgetWarnPercent: 80 },
      }),
    );
    buildAll(tmp);
    const doc = doctor(tmp);
    expect(doc.issues).toEqual([]);
    expect(doc.suggestions.join("\n")).toMatch(/approaching limit/);
  });

  it("excludes removed generated orphan markdown files when auto-sizing project_doc_max_bytes during build --remove-orphans", () => {
    writeUtf8(
      path.join(tmp, ".ai/context/modules/010-overview.md"),
      "---\nid: overview\ntargets: [root]\norder: 10\n---\n\n# Overview\n\nCompact root.\n",
    );
    writeUtf8(
      path.join(tmp, ".ai/context/scopes.json"),
      JSON.stringify({ version: 1, scopes: [] }),
    );
    writeUtf8(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md" },
        codex: { projectDocMaxBytes: "auto" },
      }),
    );

    // Seed an 8 KB orphaned generated AGENTS.md in apps/old/
    const orphanContent = [
      "<!--",
      "  GENERATED FILE: Do not edit directly.",
      "  Source: .ai/context/scopes.json",
      "  Build: ai-context build",
      "-->",
      "",
      "# Old Scope",
      "",
      "x".repeat(8192),
      "",
    ].join("\n");
    writeUtf8(path.join(tmp, "apps/old/AGENTS.md"), orphanContent);

    // Dry run with removeOrphans reports deletion without deleting on disk
    const dry = buildAll(tmp, { removeOrphans: true, dryRun: true });
    expect(dry.removed).toContain("apps/old/AGENTS.md");
    expect(fs.existsSync(path.join(tmp, "apps/old/AGENTS.md"))).toBe(true);

    // Live build --remove-orphans deletes orphan and sizes .codex/config.toml without it
    const res = buildAll(tmp, { removeOrphans: true });
    expect(res.removed).toContain("apps/old/AGENTS.md");
    expect(fs.existsSync(path.join(tmp, "apps/old/AGENTS.md"))).toBe(false);

    const expectedBytes = fs.readFileSync(path.join(tmp, "AGENTS.md")).length;
    expect(parseProjectDocMaxBytes(tmp)).toBe(expectedBytes);
    expect(expectedBytes).toBeLessThan(8192);

    // Immediate strict verify must pass cleanly
    const verify = verifyAll(tmp, { strictCodexConfig: true });
    expect(verify.ok).toBe(true);
    expect(verify.errors).toEqual([]);
  });
});

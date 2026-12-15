import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildAll, diffGenerated, doctor, lintConfig, verifyAll } from "../src/index.js";
import { writeUtf8 } from "../src/io.js";
import { copyFixture } from "./helpers.js";

describe("context engine", () => {
  it("builds generated outputs for fixture", () => {
    const cwd = copyFixture();
    const result = buildAll(cwd);
    expect(result.written.length + result.unchanged.length).toBeGreaterThan(0);

    const agents = fs.readFileSync(path.join(cwd, "AGENTS.md"), "utf8");
    const claude = fs.readFileSync(path.join(cwd, "CLAUDE.md"), "utf8");

    expect(agents).toContain("GENERATED FILE");
    expect(claude).toContain("Shared Canonical Context");
  });

  it("reports clean verify state after build", () => {
    const cwd = copyFixture();
    buildAll(cwd);
    const verify = verifyAll(cwd);

    expect(verify.ok).toBe(true);
    expect(verify.errors).toEqual([]);
  });

  it("validates wiring through lint-config", () => {
    const cwd = copyFixture();
    const lint = lintConfig(cwd);

    expect(lint.ok).toBe(true);
    expect(lint.errors).toEqual([]);
  });

  it("doctor reports content quality suggestions for skeletal rules", () => {
    const cwd = copyFixture();
    // Degrade a rule file to skeletal content
    const rulePath = path.join(cwd, ".ai/rules/backend-core.md");
    fs.writeFileSync(rulePath, "# Backend Rules\n\n- One rule.\n", "utf8");

    const result = doctor(cwd);
    expect(result.suggestions.some((s) => s.includes("thin content"))).toBe(true);
  });

  it("excludes ignored generated Markdown from diffs and orphan removal", () => {
    const cwd = copyFixture();
    try {
      execFileSync("git", ["init", "--quiet"], { cwd });
      writeUtf8(path.join(cwd, ".gitignore"), "/ignored/\n");
      buildAll(cwd);

      const marker = "<!-- Source: .ai/context/scopes.json -->\n";
      const ignoredOrphan = path.join(cwd, "ignored/orphan.md");
      writeUtf8(ignoredOrphan, marker);
      writeUtf8(path.join(cwd, "tracked-orphan.md"), marker);
      execFileSync("git", ["add", "--", "tracked-orphan.md"], { cwd });
      writeUtf8(path.join(cwd, "untracked-orphan.md"), marker);

      const expectedOrphans = ["tracked-orphan.md", "untracked-orphan.md"];
      const deletions = diffGenerated(cwd).items.filter((item) => item.type === "delete");
      expect(deletions.map((item) => item.path).sort()).toEqual(expectedOrphans);
      expect(buildAll(cwd, { removeOrphans: true }).removed.sort()).toEqual(expectedOrphans);
      expect(fs.readFileSync(ignoredOrphan, "utf8")).toBe(marker);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("detects generated orphan markdown files in diff", () => {
    const cwd = copyFixture();
    buildAll(cwd);

    const orphanPath = path.join(cwd, ".claude/rules/orphan.md");
    const orphanBody = [
      "<!--",
      "  GENERATED FILE: Do not edit directly.",
      "  Source: .ai/context/scopes.json",
      "  Build: ai-context build",
      "-->",
      "",
      "# stale"
    ].join("\n");
    fs.mkdirSync(path.dirname(orphanPath), { recursive: true });
    fs.writeFileSync(orphanPath, orphanBody, "utf8");

    const diff = diffGenerated(cwd);
    expect(diff.items).toEqual(
      expect.arrayContaining([{ path: ".claude/rules/orphan.md", type: "delete" }])
    );
  });
});

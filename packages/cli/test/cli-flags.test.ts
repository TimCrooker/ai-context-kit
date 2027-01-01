import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const cliBin = path.resolve(__dirname, "../dist/index.js");

describe("CLI --manifest flag and migrate clean error code", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aickit-cli-flags-"));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("supports --manifest across build, verify, diff, doctor, and lint-config", () => {
    fs.mkdirSync(path.join(tmp, "custom/modules"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "custom/modules/010-overview.md"),
      "---\nid: overview\ntargets: [root]\norder: 10\n---\n# Overview\n",
    );
    fs.writeFileSync(
      path.join(tmp, "custom/scopes.json"),
      JSON.stringify({ version: 1, scopes: [] }),
    );
    fs.writeFileSync(
      path.join(tmp, "custom/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: "custom/modules",
        scopesFile: "custom/scopes.json",
        targets: { root: "AGENTS.md" },
      }),
    );

    const lintOut = execFileSync(
      "node",
      [cliBin, "lint-config", "--manifest", "custom/manifest.json"],
      { cwd: tmp, encoding: "utf8" },
    );
    expect(lintOut).toContain("Config lint passed");

    // Diff detects pending creation before build
    expect(() =>
      execFileSync("node", [cliBin, "diff", "--manifest", "custom/manifest.json"], {
        cwd: tmp,
        stdio: "pipe",
      }),
    ).toThrow();

    execFileSync("node", [cliBin, "build", "--manifest", "custom/manifest.json"], {
      cwd: tmp,
      encoding: "utf8",
    });

    const verifyOut = execFileSync(
      "node",
      [cliBin, "verify", "--manifest", "custom/manifest.json"],
      { cwd: tmp, encoding: "utf8" },
    );
    expect(verifyOut).toContain("Context verify passed");

    const diffOut = execFileSync(
      "node",
      [cliBin, "diff", "--manifest", "custom/manifest.json"],
      { cwd: tmp, encoding: "utf8" },
    );
    expect(diffOut).toContain("No generated changes");

    const doctorOut = execFileSync(
      "node",
      [cliBin, "doctor", "--manifest", "custom/manifest.json"],
      { cwd: tmp, encoding: "utf8" },
    );
    expect(doctorOut).toContain("No issues detected");
  });

  it("migrate clean reports AICTX_MIGRATE_PLAN_UNAPPLIED with accurate fix hint on unapplied plan", () => {
    fs.mkdirSync(path.join(tmp, ".ai"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".ai/migration-plan.json"),
      JSON.stringify({
        version: 1,
        generated_at: "2026-01-01T00:00:00.000Z",
        generator: { kit_version: "1.5.0", cwd: tmp },
        summary: {
          total_entries_found: 0,
          actions: { move_dir: 0, promote_bare_md: 0, consolidate_symlink: 0, keep_existing: 0, REVIEW: 0 },
          review_candidates: 0,
          applied: false,
        },
        entries: [],
        review_candidates: [],
      }),
    );

    let stderr = "";
    try {
      execSync(`node ${cliBin} migrate clean`, { cwd: tmp, stdio: "pipe" });
      expect.fail("expected non-zero exit");
    } catch (err) {
      stderr = (err as { stderr?: Buffer }).stderr?.toString("utf8") ?? "";
    }
    expect(stderr).toContain("AICTX_MIGRATE_PLAN_UNAPPLIED");
    expect(stderr).toContain("ai-context migrate apply");
  });
});

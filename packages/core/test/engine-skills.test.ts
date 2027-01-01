import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAll, diffGenerated, doctor, verifyAll } from "../src/engine.js";
import { ContextError } from "../src/errors.js";

describe("buildAll with skills", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aickit-engine-skills-"));
    fs.mkdirSync(path.join(tmp, ".ai/context"), { recursive: true });
    fs.mkdirSync(path.join(tmp, ".ai/context/modules"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".ai/context/modules/010-overview.md"),
      "---\nid: overview\ntargets: [root]\norder: 10\n---\n\n# Overview\n\nSome content.\n",
    );
    fs.writeFileSync(
      path.join(tmp, ".ai/context/scopes.json"),
      JSON.stringify({ version: 1, scopes: [] }),
    );
    fs.writeFileSync(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md" },
        skills: {
          source: ".ai/skills",
          mirrors: [".agents/skills", ".claude/skills"],
        },
      }),
    );
    fs.mkdirSync(path.join(tmp, ".ai/skills/demo"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".ai/skills/demo/SKILL.md"),
      "---\nname: demo\ndescription: A demo\n---\n\n# Demo\n",
    );
  });
  afterEach(() => {
    delete process.env.AI_CONTEXT_FORCE_COPY_FALLBACK;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("creates skill mirrors during build and is truthfully idempotent on second run", () => {
    const first = buildAll(tmp);
    expect(first.upToDate).toBe(false);
    expect(first.written).toContain(".agents/skills/demo");
    expect(
      fs.lstatSync(path.join(tmp, ".agents/skills/demo")).isSymbolicLink(),
    ).toBe(true);
    expect(
      fs.lstatSync(path.join(tmp, ".claude/skills/demo")).isSymbolicLink(),
    ).toBe(true);

    const second = buildAll(tmp);
    expect(second.upToDate).toBe(true);
    expect(second.written).toEqual([]);
    expect(second.unchanged).toContain(".agents/skills/demo");
  });

  it("skipping skills entirely when manifest.skills is absent", () => {
    fs.writeFileSync(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md" },
      }),
    );
    buildAll(tmp);
    expect(fs.existsSync(path.join(tmp, ".agents/skills/demo"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".claude/skills/demo"))).toBe(false);
  });

  it("removes orphaned mirrors with --remove-orphans flag and reports upToDate=false in --check --remove-orphans", () => {
    buildAll(tmp);
    fs.rmSync(path.join(tmp, ".ai/skills/demo"), { recursive: true });

    const checkRes = buildAll(tmp, { check: true, removeOrphans: true });
    expect(checkRes.upToDate).toBe(false);
    expect(checkRes.removed).toContain(".agents/skills/demo");
    // --check does not delete on disk
    expect(fs.lstatSync(path.join(tmp, ".agents/skills/demo")).isSymbolicLink()).toBe(true);

    const liveRes = buildAll(tmp, { removeOrphans: true });
    expect(liveRes.removed).toContain(".agents/skills/demo");
    expect(fs.existsSync(path.join(tmp, ".agents/skills/demo"))).toBe(false);
  });

  it("emits only the whitelisted agent's mirror for agents: [claude]", () => {
    fs.writeFileSync(
      path.join(tmp, ".ai/skills/demo/SKILL.md"),
      "---\nname: demo\ndescription: A demo\nagents: [claude]\n---\n\n# Demo\n",
    );
    buildAll(tmp);
    expect(
      fs.lstatSync(path.join(tmp, ".claude/skills/demo")).isSymbolicLink(),
    ).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agents/skills/demo"))).toBe(false);
  });

  it("removes a mirror excluded by a newly-added agent filter with --remove-orphans", () => {
    buildAll(tmp);
    expect(fs.existsSync(path.join(tmp, ".agents/skills/demo"))).toBe(true);
    fs.writeFileSync(
      path.join(tmp, ".ai/skills/demo/SKILL.md"),
      "---\nname: demo\ndescription: A demo\nagents: [claude]\n---\n\n# Demo\n",
    );
    buildAll(tmp, { removeOrphans: true });
    expect(fs.existsSync(path.join(tmp, ".agents/skills/demo"))).toBe(false);
    expect(
      fs.lstatSync(path.join(tmp, ".claude/skills/demo")).isSymbolicLink(),
    ).toBe(true);
  });

  it("--check fails when source exists but mirror is missing", () => {
    buildAll(tmp);
    expect(fs.existsSync(path.join(tmp, ".agents/skills/demo"))).toBe(true);
    expect(buildAll(tmp, { check: true }).upToDate).toBe(true);
    fs.rmSync(path.join(tmp, ".agents/skills/demo"), {
      recursive: true,
      force: true,
    });
    const result = buildAll(tmp, { check: true });
    expect(result.upToDate).toBe(false);
  });

  it("treats AICTX_SKILL_MIRROR_CONFLICT as a real error in build, verify, and doctor", () => {
    fs.mkdirSync(path.join(tmp, ".agents/skills/demo"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".agents/skills/demo/SKILL.md"), "manual conflict");

    try {
      buildAll(tmp);
      expect.fail("expected AICTX_SKILL_MIRROR_CONFLICT");
    } catch (err) {
      expect(err).toBeInstanceOf(ContextError);
      expect((err as ContextError).code).toBe("AICTX_SKILL_MIRROR_CONFLICT");
    }

    const v = verifyAll(tmp);
    expect(v.ok).toBe(false);
    expect(v.errors.join("\n")).toContain("AICTX_SKILL_MIRROR_CONFLICT");

    const d = doctor(tmp);
    expect(d.issues.join("\n")).toContain("AICTX_SKILL_MIRROR_CONFLICT");
  });

  it("validates, detects staleness, and removes orphaned copy-fallback mirrors cleanly", () => {
    process.env.AI_CONTEXT_FORCE_COPY_FALLBACK = "1";
    buildAll(tmp);

    // Copy mirror passes verify & diff cleanly
    expect(verifyAll(tmp).ok).toBe(true);
    expect(diffGenerated(tmp).items).toEqual([]);
    expect(buildAll(tmp, { check: true }).upToDate).toBe(true);

    // Mutate source -> verify, diff, and build --check detect stale copy mirror!
    fs.writeFileSync(
      path.join(tmp, ".ai/skills/demo/SKILL.md"),
      "---\nname: demo\ndescription: Updated demo\n---\n\n# Demo v2\n",
    );
    expect(verifyAll(tmp).ok).toBe(false);
    expect(diffGenerated(tmp).items).toEqual(
      expect.arrayContaining([{ path: ".agents/skills/demo", type: "update" }]),
    );
    expect(buildAll(tmp, { check: true }).upToDate).toBe(false);

    // Rebuild refreshes copy mirror
    buildAll(tmp);
    expect(verifyAll(tmp).ok).toBe(true);

    // Delete source -> --remove-orphans removes copy mirror directory
    fs.rmSync(path.join(tmp, ".ai/skills/demo"), { recursive: true });
    const removed = buildAll(tmp, { removeOrphans: true });
    expect(removed.removed).toContain(".agents/skills/demo");
    expect(fs.existsSync(path.join(tmp, ".agents/skills/demo"))).toBe(false);
  });

  it("stays idempotent on Run 2 under real OS EPERM from fs.symlinkSync without AI_CONTEXT_FORCE_COPY_FALLBACK", () => {
    delete process.env.AI_CONTEXT_FORCE_COPY_FALLBACK;
    const eperm = Object.assign(new Error("EPERM: operation not permitted, symlink"), {
      code: "EPERM",
    });
    const spy = vi.spyOn(fs, "symlinkSync").mockImplementation(() => {
      throw eperm;
    });

    try {
      // Run 1: symlink fails with EPERM -> falls back to copy mirror
      const run1 = buildAll(tmp);
      expect(run1.upToDate).toBe(false);
      expect(run1.written).toContain(".agents/skills/demo");
      expect(run1.written).toContain(".claude/skills/demo");
      expect(run1.warnings.some((w) => w.includes("copy-fallback"))).toBe(true);
      expect(fs.lstatSync(path.join(tmp, ".agents/skills/demo")).isSymbolicLink()).toBe(false);
      expect(fs.existsSync(path.join(tmp, ".agents/skills/demo/.ai-context-mirror.json"))).toBe(true);

      // Run 2 under the same EPERM: existing copy mirror must NOT be deleted before symlink succeeds
      const run2 = buildAll(tmp);
      expect(run2.upToDate).toBe(true);
      expect(run2.written).toEqual([]);
      expect(run2.warnings).toEqual([]);
      expect(run2.unchanged).toContain(".agents/skills/demo");
      expect(run2.unchanged).toContain(".claude/skills/demo");
      expect(verifyAll(tmp).ok).toBe(true);
    } finally {
      spy.mockRestore();
    }

    // Run 3 once symlink privileges are available: cleanly upgrades copy mirror to symlink
    const run3 = buildAll(tmp);
    expect(run3.upToDate).toBe(false);
    expect(run3.written).toContain(".agents/skills/demo");
    expect(fs.lstatSync(path.join(tmp, ".agents/skills/demo")).isSymbolicLink()).toBe(true);
    expect(buildAll(tmp).upToDate).toBe(true);
  });
});

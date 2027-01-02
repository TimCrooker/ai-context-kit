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

  describe("leftover mirror swap backups", () => {
    const mirrorBase = ".agents/skills";
    const staleBackups = (): string[] =>
      fs.readdirSync(path.join(tmp, mirrorBase)).filter((n) => n.includes(".aictx-bak-"));

    function lockBackups(): { mockRestore: () => void } {
      const realRmSync = fs.rmSync;
      return vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
        if (String(target).includes(".aictx-bak-")) {
          throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
        }
        realRmSync(target, options);
      });
    }

    it("warns without failing while a replaced copy mirror's backup is locked, then removes it", () => {
      process.env.AI_CONTEXT_FORCE_COPY_FALLBACK = "1";
      buildAll(tmp);
      delete process.env.AI_CONTEXT_FORCE_COPY_FALLBACK;

      const lock = lockBackups();
      let backupRel: string;
      try {
        // The upgrade goes live and the locked backup is reported once per mirror.
        const upgrade = buildAll(tmp);
        expect(upgrade.written).toContain(`${mirrorBase}/demo`);
        expect(fs.lstatSync(path.join(tmp, mirrorBase, "demo")).isSymbolicLink()).toBe(true);
        expect(staleBackups()).toHaveLength(1);
        backupRel = `${mirrorBase}/${staleBackups()[0]!}`;
        const upgradeWarnings = upgrade.warnings.filter((w) => w.includes(backupRel));
        expect(upgradeWarnings).toHaveLength(1);
        expect(upgradeWarnings[0]).toContain("EBUSY");

        // The leftover still holds a kit marker, but is not an unmanaged mirror.
        expect(fs.existsSync(path.join(tmp, backupRel, ".ai-context-mirror.json"))).toBe(true);
        const verify = verifyAll(tmp);
        expect(verify.errors).toEqual([]);
        expect(verify.ok).toBe(true);
        expect(verify.warnings.some((w) => w.includes(backupRel))).toBe(true);
        expect(diffGenerated(tmp).items).toEqual([]);

        const check = buildAll(tmp, { check: true, removeOrphans: true });
        expect(check.upToDate).toBe(true);
        expect(check.warnings.some((w) => w.includes(backupRel))).toBe(true);

        const report = doctor(tmp);
        expect(report.issues).toEqual([]);
        expect(report.suggestions.some((s) => s.includes(backupRel))).toBe(true);
        expect(report.suggestions.some((s) => s.includes("--remove-orphans"))).toBe(false);

        // --remove-orphans warns instead of throwing EBUSY.
        const orphans = buildAll(tmp, { removeOrphans: true });
        expect(orphans.removed).toEqual([]);
        expect(orphans.upToDate).toBe(true);
        expect(orphans.warnings.some((w) => w.includes(backupRel))).toBe(true);
        expect(staleBackups()).toHaveLength(1);
      } finally {
        lock.mockRestore();
      }

      // Once the lock clears, a plain build removes the leftover.
      const cleanup = buildAll(tmp);
      expect(cleanup.removed).toContain(backupRel);
      expect(staleBackups()).toEqual([]);
      expect(fs.lstatSync(path.join(tmp, mirrorBase, "demo")).isSymbolicLink()).toBe(true);
      const after = verifyAll(tmp);
      expect(after.ok).toBe(true);
      expect(after.warnings.some((w) => w.includes("aictx-bak"))).toBe(false);
      expect(buildAll(tmp).upToDate).toBe(true);
    });

    it("removes partially deleted backups and leftover temp links but not lookalike user content", () => {
      buildAll(tmp);
      const base = path.join(tmp, mirrorBase);
      // A removal that failed partway can have deleted the marker already.
      const partial = path.join(base, ".demo.aictx-bak-123-0123456789ab");
      fs.mkdirSync(partial);
      fs.writeFileSync(path.join(partial, "SKILL.md"), "leftover");
      const link = path.join(base, ".demo.aictx-link-123-0123456789ab");
      fs.symlinkSync("../../.ai/skills/demo", link, "dir");
      const userDir = path.join(base, ".demo.aictx-bak-notes");
      fs.mkdirSync(userDir);

      expect(verifyAll(tmp).ok).toBe(true);
      const result = buildAll(tmp);
      expect(result.removed.sort()).toEqual([
        `${mirrorBase}/.demo.aictx-bak-123-0123456789ab`,
        `${mirrorBase}/.demo.aictx-link-123-0123456789ab`,
      ]);
      expect(fs.existsSync(userDir)).toBe(true);
      expect(fs.existsSync(path.join(tmp, ".ai/skills/demo/SKILL.md"))).toBe(true);
    });
  });
});

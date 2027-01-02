import { execFileSync } from "node:child_process";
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

    const backupName = ".demo.aictx-bak-123-0123456789ab";
    const linkName = ".demo.aictx-link-123-0123456789ab";

    function writeBackup(name: string, skill = "demo"): string {
      const dir = path.join(tmp, mirrorBase, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), "leftover");
      fs.writeFileSync(
        path.join(dir, ".ai-context-mirror.json"),
        JSON.stringify({ generatedBy: "ai-context-kit", source: `.ai/skills/${skill}`, digest: "x" }),
      );
      return dir;
    }

    /** Runs every command that could delete or report a mirror entry. */
    function expectLeftAlone(rel: string): void {
      for (const result of [
        buildAll(tmp),
        buildAll(tmp, { check: true, removeOrphans: true }),
        buildAll(tmp, { removeOrphans: true }),
      ]) {
        expect(result.removed).toEqual([]);
        expect(result.warnings.filter((w) => w.includes(rel))).toEqual([]);
      }
      expect(diffGenerated(tmp).items).toEqual([]);
      const verify = verifyAll(tmp);
      expect(verify.ok).toBe(true);
      expect(verify.warnings.filter((w) => w.includes(rel))).toEqual([]);
    }

    it("removes owned backups, emptied backups, and leftover temp links", () => {
      buildAll(tmp);
      const base = path.join(tmp, mirrorBase);
      writeBackup(backupName);
      // Only the final rmdir failed: the marker is gone, and so is everything else.
      const emptied = ".demo.aictx-bak-124-0123456789ab";
      fs.mkdirSync(path.join(base, emptied));
      fs.symlinkSync("../../.ai/skills/demo", path.join(base, linkName), "dir");

      expect(verifyAll(tmp).ok).toBe(true);
      const result = buildAll(tmp);
      expect(result.removed.sort()).toEqual(
        [backupName, emptied, linkName].map((name) => `${mirrorBase}/${name}`).sort(),
      );
      expect(result.warnings).toEqual([]);
      expect(fs.readdirSync(base)).toEqual(["demo"]);
      expect(fs.existsSync(path.join(tmp, ".ai/skills/demo/SKILL.md"))).toBe(true);
    });

    it("removes a leftover once when two mirror bases resolve to the same directory", () => {
      buildAll(tmp);
      fs.rmSync(path.join(tmp, ".claude/skills"), { recursive: true });
      fs.symlinkSync("../.agents/skills", path.join(tmp, ".claude/skills"), "dir");
      writeBackup(backupName);

      const result = buildAll(tmp);
      expect(result.removed).toEqual([`${mirrorBase}/${backupName}`]);
      expect(result.warnings).toEqual([]);
      expect(staleBackups()).toEqual([]);
    });

    it.each([
      ["an impossible skill name", ".My.notes.aictx-bak-123-0123456789ab"],
      ["a valid skill name", ".valid-skill.aictx-bak-123-0123456789ab"],
      ["an active skill name", backupName],
      ["a non-generated suffix", ".demo.aictx-bak-notes"],
    ])("never deletes a markerless user directory with %s", (_label, name) => {
      buildAll(tmp);
      const dir = path.join(tmp, mirrorBase, name);
      fs.mkdirSync(path.join(dir, "nested"), { recursive: true });
      fs.writeFileSync(path.join(dir, "nested/notes.md"), "mine");

      expectLeftAlone(name);
      expect(fs.readFileSync(path.join(dir, "nested/notes.md"), "utf8")).toBe("mine");
    });

    it.each([
      ["an impossible skill name", ".My.notes.aictx-bak-123-0123456789ab", "My.notes"],
      ["another skill's marker", backupName, "other"],
    ])("never deletes a marked directory with %s", (_label, name, skill) => {
      buildAll(tmp);
      const dir = writeBackup(name, skill);

      expectLeftAlone(name);
      expect(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).toBe("leftover");
    });

    it("never deletes a directory whose marker is not a kit marker", () => {
      buildAll(tmp);
      const dir = writeBackup(backupName);
      fs.writeFileSync(path.join(dir, ".ai-context-mirror.json"), '{"generatedBy":"someone-else"}');

      expectLeftAlone(backupName);
      expect(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).toBe("leftover");
    });

    it.each([
      ["outside the skills root", ".valid-skill.aictx-link-123-0123456789ab", "../../user-notes"],
      ["at a different skill", ".valid-skill.aictx-link-123-0123456789ab", "../../.ai/skills/demo"],
      ["with an impossible skill name", ".My.notes.aictx-link-123-0123456789ab", "../../user-notes"],
    ])("never deletes a symlink %s", (_label, name, target) => {
      buildAll(tmp);
      fs.mkdirSync(path.join(tmp, "user-notes"));
      fs.writeFileSync(path.join(tmp, "user-notes/notes.txt"), "mine");
      const link = path.join(tmp, mirrorBase, name);
      fs.symlinkSync(target, link, "dir");

      expectLeftAlone(name);
      expect(fs.readlinkSync(link)).toBe(target);
      expect(fs.readFileSync(path.join(tmp, "user-notes/notes.txt"), "utf8")).toBe("mine");
    });

    /** Fail `methods` with EBUSY for any path that `isLocked` accepts. */
    function lockFs(
      methods: ("rmSync" | "unlinkSync" | "rmdirSync" | "readFileSync")[],
      isLocked: (target: string) => boolean,
    ): () => void {
      const spies = methods.map((method) => {
        const real = fs[method] as (...args: unknown[]) => unknown;
        return vi.spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
          if (isLocked(String(args[0]))) {
            throw Object.assign(new Error(`EBUSY: resource busy or locked, ${method}`), {
              code: "EBUSY",
            });
          }
          return real(...args);
        }) as never);
      });
      return () => spies.forEach((spy) => spy.mockRestore());
    }

    it.each([
      // Entries before the locked one are deleted; the marker must still be there.
      ["a skill file", ["SKILL.md", ".ai-context-mirror.json"], (t: string) => t.endsWith("SKILL.md")],
      ["the marker", [".ai-context-mirror.json"], (t: string) => t.endsWith("mirror.json")],
      ["the directory", [], (t: string) => /aictx-bak-[^/\\]+$/.test(t)],
    ])("recovers a backup removal interrupted by a lock on %s", (_label, left, matches) => {
      fs.writeFileSync(path.join(tmp, ".ai/skills/demo/EXTRA.md"), "extra");
      process.env.AI_CONTEXT_FORCE_COPY_FALLBACK = "1";
      buildAll(tmp);
      delete process.env.AI_CONTEXT_FORCE_COPY_FALLBACK;

      const unlock = lockFs(
        ["rmSync", "unlinkSync", "rmdirSync"],
        (target) => target.includes(".aictx-bak-") && matches(target),
      );
      let backup: string;
      try {
        const upgrade = buildAll(tmp);
        expect(staleBackups()).toHaveLength(1);
        backup = staleBackups()[0]!;
        expect(fs.readdirSync(path.join(tmp, mirrorBase, backup)).sort()).toEqual([...left].sort());
        expect(upgrade.warnings.filter((w) => w.includes(backup))).toEqual([
          expect.stringContaining("EBUSY"),
        ]);

        // A retry under the same lock makes no progress but loses nothing either.
        expect(buildAll(tmp).warnings.some((w) => w.includes(backup))).toBe(true);
        expect(fs.readdirSync(path.join(tmp, mirrorBase, backup)).sort()).toEqual([...left].sort());
      } finally {
        unlock();
      }

      const cleanup = buildAll(tmp);
      expect(cleanup.removed).toContain(`${mirrorBase}/${backup}`);
      expect(cleanup.warnings).toEqual([]);
      expect(staleBackups()).toEqual([]);
    });

    it.each([
      ["the file system walk", false],
      ["Git", true],
    ])("no command reads an unreadable backup when listing files via %s", (_label, useGit) => {
      if (useGit) execFileSync("git", ["init", "-q"], { cwd: tmp });
      // Exercise the doc budget scans too: they read every AGENTS.md and CLAUDE.md.
      const manifestPath = path.join(tmp, ".ai/context/manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as object;
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          ...manifest,
          codex: { projectDocMaxBytes: "auto" },
          budgets: { scopedChainMaxBytes: 100_000 },
        }),
      );
      fs.writeFileSync(path.join(tmp, ".ai/skills/demo/AGENTS.md"), "# Nested agents doc\n");
      fs.writeFileSync(path.join(tmp, ".ai/skills/demo/CLAUDE.md"), "# Nested claude doc\n");
      process.env.AI_CONTEXT_FORCE_COPY_FALLBACK = "1";
      buildAll(tmp);
      delete process.env.AI_CONTEXT_FORCE_COPY_FALLBACK;

      const inBackup = (target: string): boolean => target.includes(".aictx-bak-");
      const unlockRemoval = lockFs(["rmSync", "unlinkSync", "rmdirSync"], inBackup);
      const unlockReads = lockFs(
        ["readFileSync"],
        (target) => inBackup(target) && target.endsWith(".md"),
      );
      let backupRel: string;
      try {
        // build
        const upgrade = buildAll(tmp);
        expect(staleBackups()).toHaveLength(1);
        backupRel = `${mirrorBase}/${staleBackups()[0]!}`;
        expect(() => fs.readFileSync(path.join(tmp, backupRel, "SKILL.md"))).toThrow("EBUSY");
        const warnsOnce = (messages: string[]): void =>
          expect(messages.filter((m) => m.includes(backupRel))).toHaveLength(1);
        warnsOnce(upgrade.warnings);
        const rebuild = buildAll(tmp);
        expect(rebuild.upToDate).toBe(true);
        warnsOnce(rebuild.warnings);

        // build --check
        const check = buildAll(tmp, { check: true });
        expect(check.upToDate).toBe(true);
        warnsOnce(check.warnings);

        // verify
        const verify = verifyAll(tmp);
        expect(verify.errors).toEqual([]);
        expect(verify.ok).toBe(true);
        warnsOnce(verify.warnings);

        // doctor
        const report = doctor(tmp);
        expect(report.issues).toEqual([]);
        warnsOnce(report.suggestions);

        // diff
        expect(diffGenerated(tmp).items).toEqual([]);

        // build --remove-orphans
        for (const check of [true, false]) {
          const orphans = buildAll(tmp, { check, removeOrphans: true });
          expect(orphans.upToDate).toBe(true);
          expect(orphans.removed).toEqual([]);
          warnsOnce(orphans.warnings);
        }
      } finally {
        unlockReads();
        unlockRemoval();
      }

      const cleanup = buildAll(tmp);
      expect(cleanup.removed).toContain(backupRel);
      expect(cleanup.warnings).toEqual([]);
      expect(staleBackups()).toEqual([]);
      expect(verifyAll(tmp).ok).toBe(true);
    });

    it("never deletes a user symlink that only lexically points at the skill source", () => {
      // `.agents/skills` is an alias into a nested workspace, so this relative target
      // resolves to the workspace's skill, not to the (missing) configured one.
      fs.mkdirSync(path.join(tmp, "workspace/.agents/skills"), { recursive: true });
      fs.mkdirSync(path.join(tmp, ".agents"));
      fs.symlinkSync("../workspace/.agents/skills", path.join(tmp, mirrorBase), "dir");
      const userSkill = path.join(tmp, "workspace/.ai/skills/valid-skill");
      fs.mkdirSync(userSkill, { recursive: true });
      fs.writeFileSync(path.join(userSkill, "notes.txt"), "mine");
      const name = ".valid-skill.aictx-link-123-0123456789ab";
      const link = path.join(tmp, mirrorBase, name);
      fs.symlinkSync("../../.ai/skills/valid-skill", link, "dir");
      expect(fs.realpathSync(link)).toBe(fs.realpathSync(userSkill));
      expect(fs.existsSync(path.join(tmp, ".ai/skills/valid-skill"))).toBe(false);

      const expectUntouched = (): void => {
        const result = buildAll(tmp);
        expect(result.removed).toEqual([]);
        expect(result.warnings.filter((w) => w.includes(name))).toEqual([]);
        expect(fs.readlinkSync(link)).toBe("../../.ai/skills/valid-skill");
        expect(fs.readFileSync(path.join(link, "notes.txt"), "utf8")).toBe("mine");
      };
      expectUntouched();

      // Still the user's link when the configured skill exists but is a different directory.
      fs.mkdirSync(path.join(tmp, ".ai/skills/valid-skill"));
      fs.writeFileSync(
        path.join(tmp, ".ai/skills/valid-skill/SKILL.md"),
        "---\nname: valid-skill\ndescription: Another skill\n---\n\n# Valid skill\n",
      );
      expectUntouched();
    });

    it("never deletes a user symlink whose target goes up through another symlink", () => {
      // `alias/..` is `workspace`, so the link points at the workspace's skill even though
      // collapsing the `..` as text would give the configured one, which also exists.
      const userSkill = path.join(tmp, "workspace/.ai/skills/demo");
      fs.mkdirSync(path.join(tmp, "workspace/inner"), { recursive: true });
      fs.mkdirSync(userSkill, { recursive: true });
      fs.writeFileSync(path.join(userSkill, "notes.txt"), "mine");
      fs.symlinkSync("workspace/inner", path.join(tmp, "alias"), "dir");
      buildAll(tmp);
      const link = path.join(tmp, mirrorBase, linkName);
      const target = "../../alias/../.ai/skills/demo";
      fs.symlinkSync(target, link, "dir");
      expect(fs.statSync(link).ino).toBe(fs.statSync(userSkill).ino);

      expectLeftAlone(linkName);
      expect(fs.readlinkSync(link)).toBe(target);
      expect(fs.readFileSync(path.join(link, "notes.txt"), "utf8")).toBe("mine");
    });

    /** Turns on every doc budget scan; they read all AGENTS.md and CLAUDE.md files. */
    function enableBudgets(): void {
      const manifestPath = path.join(tmp, ".ai/context/manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as object;
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          ...manifest,
          codex: { projectDocMaxBytes: "auto" },
          budgets: { scopedChainMaxBytes: 100_000 },
        }),
      );
    }

    /** All six commands succeed, and the ones that report warnings mention `rel` once. */
    function expectCommandsTolerate(rel: string): void {
      const warnsOnce = (messages: string[]): void =>
        expect(messages.filter((m) => m.includes(rel))).toHaveLength(1);
      for (const options of [
        {},
        { check: true },
        { check: true, removeOrphans: true },
        { removeOrphans: true },
      ]) {
        const result = buildAll(tmp, options);
        expect(result.upToDate).toBe(true);
        expect(result.removed).toEqual([]);
        warnsOnce(result.warnings);
      }
      const verify = verifyAll(tmp);
      expect(verify.errors).toEqual([]);
      expect(verify.ok).toBe(true);
      warnsOnce(verify.warnings);
      const report = doctor(tmp);
      expect(report.issues).toEqual([]);
      warnsOnce(report.suggestions);
      expect(diffGenerated(tmp).items).toEqual([]);
    }

    it.each([
      ["the file system walk", false],
      ["Git", true],
    ])("keeps and ignores a backup whose marker is locked when listing files via %s", (_label, useGit) => {
      if (useGit) execFileSync("git", ["init", "-q"], { cwd: tmp });
      enableBudgets();
      buildAll(tmp);
      const dir = writeBackup(backupName);
      fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Locked\n");
      const files = fs.readdirSync(dir).sort();

      // Removal is not locked: only the ownership check keeps the directory alive.
      const unlock = lockFs(["readFileSync"], (target) => target.includes(".aictx-bak-"));
      try {
        expectCommandsTolerate(`${mirrorBase}/${backupName}`);
        expect(buildAll(tmp).warnings).toEqual([expect.stringContaining("EBUSY")]);
      } finally {
        unlock();
      }
      expect(fs.readdirSync(dir).sort()).toEqual(files);

      // Once the marker is readable again it proves ownership.
      expect(buildAll(tmp).removed).toEqual([`${mirrorBase}/${backupName}`]);
      expect(staleBackups()).toEqual([]);
    });

    /** `physicalBase` is the real directory that the symlinked mirror base resolves to. */
    function expectPhysicalBackupIgnored(physicalBase: string, useGit: boolean): void {
      if (useGit) execFileSync("git", ["init", "-q"], { cwd: tmp });
      enableBudgets();
      buildAll(tmp);
      const dir = writeBackup(backupName);
      fs.mkdirSync(path.join(dir, "nested"));
      fs.writeFileSync(path.join(dir, "nested/AGENTS.md"), "# Locked\n");

      const inBackup = (target: string): boolean => target.includes(".aictx-bak-");
      const unlockRemoval = lockFs(["rmSync", "unlinkSync", "rmdirSync"], inBackup);
      const unlockReads = lockFs(
        ["readFileSync"],
        (target) => inBackup(target) && target.endsWith(".md"),
      );
      try {
        const physical = path.join(tmp, physicalBase, backupName, "nested/AGENTS.md");
        expect(() => fs.readFileSync(physical)).toThrow("EBUSY");
        expectCommandsTolerate(`${mirrorBase}/${backupName}`);
        expect(staleBackups()).toEqual([backupName]);
      } finally {
        unlockReads();
        unlockRemoval();
      }

      expect(buildAll(tmp).removed).toEqual([`${mirrorBase}/${backupName}`]);
      expect(staleBackups()).toEqual([]);
    }

    it.each([
      ["the file system walk", false],
      ["Git", true],
    ])("ignores a locked backup under its physical path when listing files via %s", (_label, useGit) => {
      fs.mkdirSync(path.join(tmp, ".agents/store"), { recursive: true });
      fs.symlinkSync("store", path.join(tmp, mirrorBase), "dir");
      expectPhysicalBackupIgnored(".agents/store", useGit);
    });

    it.each([
      ["the file system walk", false],
      ["Git", true],
    ])("ignores a locked backup when the mirror base goes up through another symlink, via %s", (_label, useGit) => {
      // `pivot/..` is `workspace`, not `.agents`, so the base is really `workspace/store`.
      fs.mkdirSync(path.join(tmp, "workspace/inner"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "workspace/store"));
      fs.mkdirSync(path.join(tmp, ".agents"));
      fs.symlinkSync("../workspace/inner", path.join(tmp, ".agents/pivot"), "dir");
      fs.symlinkSync("pivot/../store", path.join(tmp, mirrorBase), "dir");
      expectPhysicalBackupIgnored("workspace/store", useGit);
    });

    it("still counts the skill source's docs while a temp link to it is left over", () => {
      enableBudgets();
      fs.writeFileSync(path.join(tmp, ".ai/skills/demo/AGENTS.md"), "x".repeat(50_000));
      buildAll(tmp);
      fs.symlinkSync("../../.ai/skills/demo", path.join(tmp, mirrorBase, linkName), "dir");

      // Excluding the link's target would change the expected project_doc_max_bytes.
      expect(buildAll(tmp, { check: true }).upToDate).toBe(true);
      expect(verifyAll(tmp).errors).toEqual([]);
    });
  });
});

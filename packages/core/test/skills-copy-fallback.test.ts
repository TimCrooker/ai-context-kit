import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COPY_MIRROR_MARKER_FILE,
  createMirrorCopy,
  isCopyMirrorCurrent,
  readCopyMirrorMarker,
} from "../src/skills.js";

describe("createMirrorCopy", () => {
  let tmp: string;
  let sourceDir: string;
  let mirrorPath: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aickit-copy-"));
    sourceDir = path.join(tmp, ".ai/skills/demo");
    fs.mkdirSync(path.join(sourceDir, "references"), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(sourceDir, "SKILL.md"),
      "---\nname: demo\ndescription: x\n---\nbody\n",
    );
    fs.writeFileSync(path.join(sourceDir, "references/notes.md"), "notes");
    fs.writeFileSync(path.join(sourceDir, "scripts/run.sh"), "#!/bin/bash\n");
    mirrorPath = path.join(tmp, ".agents/skills/demo");
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("recursively copies the source directory tree", () => {
    const changed = createMirrorCopy(sourceDir, mirrorPath, tmp);
    expect(changed).toBe(true);
    expect(fs.existsSync(path.join(mirrorPath, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(mirrorPath, "references/notes.md"))).toBe(true);
    expect(fs.existsSync(path.join(mirrorPath, "scripts/run.sh"))).toBe(true);
  });

  it("preserves SKILL.md byte-identically with line-1 YAML frontmatter and writes a sidecar marker", () => {
    createMirrorCopy(sourceDir, mirrorPath, tmp);
    const sourceContent = fs.readFileSync(path.join(sourceDir, "SKILL.md"), "utf8");
    const copied = fs.readFileSync(path.join(mirrorPath, "SKILL.md"), "utf8");
    expect(copied).toBe(sourceContent);
    expect(copied.startsWith("---\n")).toBe(true);

    const marker = readCopyMirrorMarker(mirrorPath);
    expect(marker).not.toBeNull();
    expect(marker?.generatedBy).toBe("ai-context-kit");
    expect(marker?.source).toBe(".ai/skills/demo");
    expect(marker?.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.existsSync(path.join(mirrorPath, COPY_MIRROR_MARKER_FILE))).toBe(true);
    expect(isCopyMirrorCurrent(sourceDir, mirrorPath, tmp)).toBe(true);
  });

  it("is idempotent and returns false when copy mirror is already up to date", () => {
    expect(createMirrorCopy(sourceDir, mirrorPath, tmp)).toBe(true);
    expect(createMirrorCopy(sourceDir, mirrorPath, tmp)).toBe(false);
  });

  it("sets exec bit on .sh files (POSIX only)", () => {
    if (process.platform === "win32") return;
    createMirrorCopy(sourceDir, mirrorPath, tmp);
    const mode = fs.statSync(path.join(mirrorPath, "scripts/run.sh")).mode;
    expect(mode & 0o111).not.toBe(0);
  });

  it("refreshes existing kit-managed copy mirror when source changes", () => {
    createMirrorCopy(sourceDir, mirrorPath, tmp);
    fs.writeFileSync(
      path.join(sourceDir, "SKILL.md"),
      "---\nname: demo\ndescription: v2\n---\nbody\n",
    );
    expect(isCopyMirrorCurrent(sourceDir, mirrorPath, tmp)).toBe(false);
    expect(createMirrorCopy(sourceDir, mirrorPath, tmp)).toBe(true);
    const copied = fs.readFileSync(path.join(mirrorPath, "SKILL.md"), "utf8");
    expect(copied).toContain("description: v2");
    expect(isCopyMirrorCurrent(sourceDir, mirrorPath, tmp)).toBe(true);
  });

  it("throws AICTX_SKILL_MIRROR_CONFLICT if an unmanaged user directory exists at mirrorPath", () => {
    fs.mkdirSync(mirrorPath, { recursive: true });
    fs.writeFileSync(path.join(mirrorPath, "SKILL.md"), "hand-authored");
    expect(() => createMirrorCopy(sourceDir, mirrorPath, tmp)).toThrow(/Cannot create skill mirror/);
  });
});

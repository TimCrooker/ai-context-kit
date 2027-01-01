import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const cliBin = path.resolve(__dirname, "../dist/index.js");

describe("ai-context init --upgrade", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aickit-init-upgrade-"));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("preserves existing user settings while adding missing skills block and refreshing schemas", () => {
    fs.mkdirSync(path.join(tmp, ".ai/context/schemas"), { recursive: true });
    fs.mkdirSync(path.join(tmp, ".ai/context/modules"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".ai/context/modules/010-project-overview.md"),
      "---\nid: custom\ntargets: [root]\norder: 10\n---\n# Custom Overview\n",
    );
    fs.writeFileSync(
      path.join(tmp, ".ai/context/schemas/manifest.schema.json"),
      JSON.stringify({ stale: true }),
    );
    const customManifest = JSON.stringify({
      version: 1,
      modulesDir: ".ai/context/modules",
      scopesFile: ".ai/context/scopes.json",
      targets: { root: "CUSTOM_AGENTS.md" },
      headers: { kitNotice: "compact" },
    });
    fs.writeFileSync(path.join(tmp, ".ai/context/manifest.json"), customManifest);

    execSync(`node ${cliBin} init --upgrade --template standard`, { cwd: tmp });

    const manifest = JSON.parse(
      fs.readFileSync(path.join(tmp, ".ai/context/manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    // User settings are preserved
    expect((manifest.targets as Record<string, unknown>).root).toBe("CUSTOM_AGENTS.md");
    expect((manifest.headers as Record<string, unknown>).kitNotice).toBe("compact");
    // Missing skills block was migrated in
    expect(manifest.skills).toEqual({
      source: ".ai/skills",
      mirrors: [".agents/skills", ".claude/skills"],
      metaSkill: true,
    });
    // Existing module was NOT overwritten
    expect(
      fs.readFileSync(path.join(tmp, ".ai/context/modules/010-project-overview.md"), "utf8"),
    ).toContain("Custom Overview");
    // Stale schema WAS updated
    const refreshedSchema = JSON.parse(
      fs.readFileSync(path.join(tmp, ".ai/context/schemas/manifest.schema.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(refreshedSchema.title).toBe("ai-context manifest");
    expect(fs.existsSync(path.join(tmp, ".ai/context/schemas/mcp.schema.json"))).toBe(true);
  });

  it("seeds .ai/skills/ai-context-kit/ and refreshes both meta-skills with --refresh-meta-skill", () => {
    fs.mkdirSync(path.join(tmp, ".ai/context"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md" },
      }),
    );
    execSync(`node ${cliBin} init --upgrade --template standard`, { cwd: tmp });
    expect(fs.existsSync(path.join(tmp, ".ai/skills/ai-context-kit/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".ai/skills/ai-context-migrate/SKILL.md"))).toBe(true);

    // Overwrite both meta-skills with stale placeholders and verify --refresh-meta-skill refreshes BOTH
    fs.writeFileSync(path.join(tmp, ".ai/skills/ai-context-kit/SKILL.md"), "stale-kit");
    fs.writeFileSync(path.join(tmp, ".ai/skills/ai-context-migrate/SKILL.md"), "stale-migrate");

    execSync(`node ${cliBin} init --upgrade --refresh-meta-skill --template standard`, { cwd: tmp });
    expect(
      fs.readFileSync(path.join(tmp, ".ai/skills/ai-context-kit/SKILL.md"), "utf8"),
    ).toContain("name: ai-context-kit");
    expect(
      fs.readFileSync(path.join(tmp, ".ai/skills/ai-context-migrate/SKILL.md"), "utf8"),
    ).toContain("name: ai-context-migrate");
  });
});

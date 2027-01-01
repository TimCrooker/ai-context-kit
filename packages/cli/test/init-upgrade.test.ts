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

  it("does not seed template sample modules or rules into an existing repo during init --upgrade", () => {
    fs.mkdirSync(path.join(tmp, ".ai/context/modules"), { recursive: true });
    fs.mkdirSync(path.join(tmp, ".ai/rules"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".ai/context/modules/010-acme-overview.md"),
      "---\nid: acme-overview\ntargets: [root]\norder: 10\n---\n# Acme Overview\n\nReal repo docs only.\n",
    );
    fs.writeFileSync(
      path.join(tmp, ".ai/rules/acme-api.md"),
      "# Acme API\n\n## Verification\n- pnpm test\n\n## Gotchas\n- none\n",
    );
    fs.writeFileSync(
      path.join(tmp, ".ai/context/scopes.json"),
      JSON.stringify({
        version: 1,
        scopes: [
          {
            id: "api",
            codexTarget: "api",
            includes: [".ai/rules/acme-api.md"],
            codexAgents: ["apps/api/AGENTS.md"],
            claudeMemories: ["apps/api/CLAUDE.md"],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md", api: "apps/api/AGENTS.md" },
      }),
    );

    execSync(`node ${cliBin} init --upgrade --template standard`, { cwd: tmp });

    // No template sample modules or rules were seeded
    expect(fs.existsSync(path.join(tmp, ".ai/context/modules/010-project-overview.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".ai/rules/app-core.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".ai/rules/testing.md"))).toBe(false);

    // Custom modules/rules remain untouched and AGENTS.md has zero sample boilerplate
    expect(
      fs.readFileSync(path.join(tmp, ".ai/context/modules/010-acme-overview.md"), "utf8"),
    ).toContain("Real repo docs only.");
    const agents = fs.readFileSync(path.join(tmp, "AGENTS.md"), "utf8");
    expect(agents).toContain("# Acme Overview");
    expect(agents).not.toContain("Describe your project");
    expect(agents).not.toContain("App Core Rules");

    // Upgrade still migrated manifest.skills, schemas, and bundled meta-skills
    const manifest = JSON.parse(
      fs.readFileSync(path.join(tmp, ".ai/context/manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(manifest.skills).toBeTruthy();
    expect(fs.existsSync(path.join(tmp, ".ai/context/schemas/manifest.schema.json"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".ai/skills/ai-context-kit/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".ai/skills/ai-context-migrate/SKILL.md"))).toBe(true);
  });

  it("fresh init --template monorepo && build does not advertise .claude/rules/*.md in AGENTS.md or CLAUDE.md", () => {
    execSync(`node ${cliBin} init --template monorepo`, { cwd: tmp });
    execSync(`node ${cliBin} build`, { cwd: tmp });

    const agents = fs.readFileSync(path.join(tmp, "AGENTS.md"), "utf8");
    const claude = fs.readFileSync(path.join(tmp, "CLAUDE.md"), "utf8");
    expect(agents).not.toContain(".claude/rules/*.md");
    expect(claude).not.toContain(".claude/rules/*.md");
  });
});

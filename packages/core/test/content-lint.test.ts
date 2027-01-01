import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAll,
  doctor,
  findBrokenLinks,
  findOrphanedSources,
  lintContent,
  loadManifest,
  loadModules,
  loadScopeManifest,
  stripFencedCodeBlocks,
} from "../src/index.js";
import { writeUtf8 } from "../src/io.js";
import { copyFixture } from "./helpers.js";

function loadFixtureContext(cwd: string) {
  const manifest = loadManifest(cwd);
  const scopeManifest = loadScopeManifest(cwd, manifest);
  const modules = loadModules(cwd, manifest);
  return { manifest, scopeManifest, modules };
}

describe("content lint", () => {
  it("returns no suggestions for well-structured fixture", () => {
    const cwd = copyFixture();
    const { manifest, scopeManifest, modules } = loadFixtureContext(cwd);
    const result = lintContent(cwd, manifest, scopeManifest, modules);
    expect(result.suggestions).toEqual([]);
  });

  it("flags missing Gotchas section", () => {
    const cwd = copyFixture();
    const rulePath = path.join(cwd, ".ai/rules/backend-core.md");
    const content = fs.readFileSync(rulePath, "utf8");
    const stripped = content.replace(/## Gotchas[\s\S]*$/, "");
    fs.writeFileSync(rulePath, stripped, "utf8");

    const { manifest, scopeManifest, modules } = loadFixtureContext(cwd);
    const result = lintContent(cwd, manifest, scopeManifest, modules);
    expect(result.suggestions).toEqual(
      expect.arrayContaining([expect.stringContaining("missing ## Gotchas")]),
    );
  });

  it("accepts Gotchas and Verification heading aliases (### Gotchas, Pitfalls, Caveats, Testing, Checks)", () => {
    const cwd = copyFixture();
    const rulePath = path.join(cwd, ".ai/rules/backend-core.md");
    fs.writeFileSync(
      rulePath,
      [
        "# Backend Rules",
        "",
        "- Keep handlers thin",
        "- Validate DTOs",
        "- Return structured errors",
        "",
        "### Caveats",
        "",
        "- Never trust tenant id from request body",
        "",
        "## Testing",
        "",
        "- Run pnpm test",
      ].join("\n"),
      "utf8",
    );

    const { manifest, scopeManifest, modules } = loadFixtureContext(cwd);
    const result = lintContent(cwd, manifest, scopeManifest, modules);
    expect(result.suggestions).toEqual([]);
  });

  it("recognizes concise pointer/router slices without flagging thin content or missing Gotchas/Verification", () => {
    const cwd = copyFixture();
    const rulePath = path.join(cwd, ".ai/rules/ui-core.md");
    fs.writeFileSync(
      rulePath,
      [
        "# UI Router",
        "",
        "- Invoke the `web-ui` skill for component design.",
        "- See [backend rules](./backend-core.md) for API contracts.",
      ].join("\n"),
      "utf8",
    );

    const { manifest, scopeManifest, modules } = loadFixtureContext(cwd);
    const result = lintContent(cwd, manifest, scopeManifest, modules);
    expect(result.suggestions).toEqual([]);
  });

  it("flags missing Verification section", () => {
    const cwd = copyFixture();
    const rulePath = path.join(cwd, ".ai/rules/frontend-core.md");
    const content = fs.readFileSync(rulePath, "utf8");
    const stripped = content.replace(/## Verification[\s\S]*?(## |$)/, "$1");
    fs.writeFileSync(rulePath, stripped, "utf8");

    const { manifest, scopeManifest, modules } = loadFixtureContext(cwd);
    const result = lintContent(cwd, manifest, scopeManifest, modules);
    expect(result.suggestions).toEqual(
      expect.arrayContaining([expect.stringContaining("missing ## Verification")]),
    );
  });

  it("flags thin rule files", () => {
    const cwd = copyFixture();
    const rulePath = path.join(cwd, ".ai/rules/backend-core.md");
    fs.writeFileSync(rulePath, "# Backend Rules\n\n- One rule.\n", "utf8");

    const { manifest, scopeManifest, modules } = loadFixtureContext(cwd);
    const result = lintContent(cwd, manifest, scopeManifest, modules);
    expect(result.suggestions).toEqual(
      expect.arrayContaining([expect.stringContaining("thin content")]),
    );
  });

  it("flags placeholder markers outside fenced code blocks and ignores them inside fences", () => {
    const cwd = copyFixture();
    const rulePath = path.join(cwd, ".ai/rules/security-core.md");
    const content = fs.readFileSync(rulePath, "utf8");

    // Inside fenced code block -> should NOT trigger
    fs.writeFileSync(
      rulePath,
      content + "\n\n```ts\n// TODO: example inside code fence\n```\n",
      "utf8",
    );
    let ctx = loadFixtureContext(cwd);
    expect(lintContent(cwd, ctx.manifest, ctx.scopeManifest, ctx.modules).suggestions).toEqual([]);

    // Outside fenced code block -> SHOULD trigger
    fs.writeFileSync(rulePath, content + "\n\n<!-- TODO: add more rules -->\n", "utf8");
    ctx = loadFixtureContext(cwd);
    expect(
      lintContent(cwd, ctx.manifest, ctx.scopeManifest, ctx.modules).suggestions,
    ).toEqual(expect.arrayContaining([expect.stringContaining("placeholder markers")]));
  });

  it("supports inline ai-context-lint-disable comments and manifest.doctor config", () => {
    const cwd = copyFixture();
    const rulePath = path.join(cwd, ".ai/rules/backend-core.md");
    fs.writeFileSync(
      rulePath,
      "<!-- ai-context-lint-disable -->\n# Thin File\n\n- TODO: intentionally suppressed.\n",
      "utf8",
    );
    let ctx = loadFixtureContext(cwd);
    expect(lintContent(cwd, ctx.manifest, ctx.scopeManifest, ctx.modules).suggestions).toEqual([]);

    // Rule-specific disable + manifest.doctor.rules & ignorePaths
    fs.writeFileSync(
      rulePath,
      "<!-- ai-context-lint-disable requireGotchas minLines -->\n# File\n\n## Verification\n- run tests\n",
      "utf8",
    );
    ctx = loadFixtureContext(cwd);
    expect(lintContent(cwd, ctx.manifest, ctx.scopeManifest, ctx.modules).suggestions).toEqual([]);

    // manifest.doctor.ignorePaths
    fs.writeFileSync(rulePath, "# Thin\n- x\n", "utf8");
    const mfstPath = path.join(cwd, ".ai/context/manifest.json");
    const mfst = JSON.parse(fs.readFileSync(mfstPath, "utf8"));
    mfst.doctor = { ignorePaths: [".ai/rules/backend-*.md"] };
    fs.writeFileSync(mfstPath, JSON.stringify(mfst, null, 2));
    ctx = loadFixtureContext(cwd);
    expect(lintContent(cwd, ctx.manifest, ctx.scopeManifest, ctx.modules).suggestions).toEqual([]);
  });

  it("flags oversized root modules with updated wording", () => {
    const cwd = copyFixture();
    const modulePath = path.join(cwd, ".ai/context/modules/010-context-system.md");
    const lines = [
      "---",
      "id: context-system",
      "targets:",
      "  - root",
      "order: 10",
      "---",
      "# Context System",
      "",
    ];
    for (let i = 0; i < 100; i++) {
      lines.push(`Line ${i + 1} of context system documentation.`);
    }
    fs.writeFileSync(modulePath, lines.join("\n"), "utf8");

    const { manifest, scopeManifest, modules } = loadFixtureContext(cwd);
    const result = lintContent(cwd, manifest, scopeManifest, modules);
    expect(result.suggestions).toEqual(
      expect.arrayContaining([
        expect.stringContaining("move domain details to scoped context files or skills"),
      ]),
    );
  });

  it("handles CommonMark 4-backtick nested fences and inline triple-backtick spans in stripFencedCodeBlocks and lintContent", () => {
    const sample = [
      "````markdown",
      "```bash",
      "# shell comment",
      "```",
      "TODO inside outer four-backtick fence",
      "````",
      "",
      "```inline``` text",
      "",
      "## Heading",
      "TODO outside fence",
    ].join("\n");

    const stripped = stripFencedCodeBlocks(sample);
    expect(stripped).not.toContain("# shell comment");
    expect(stripped).not.toContain("TODO inside outer four-backtick fence");
    expect(stripped).toContain("```inline``` text");
    expect(stripped).toContain("## Heading");
    expect(stripped).toContain("TODO outside fence");

    const cwd = copyFixture();
    const rulePath = path.join(cwd, ".ai/rules/security-core.md");
    fs.writeFileSync(
      rulePath,
      [
        "# Security",
        "- rule 1",
        "- rule 2",
        "- rule 3",
        "````markdown",
        "```bash",
        "# shell comment",
        "```",
        "TODO inside outer fence",
        "````",
        "```inline``` text",
        "",
        "## Verification",
        "- pnpm test",
        "",
        "## Gotchas",
        "- watch out",
      ].join("\n"),
      "utf8",
    );
    const ctx = loadFixtureContext(cwd);
    expect(lintContent(cwd, ctx.manifest, ctx.scopeManifest, ctx.modules).suggestions).toEqual([]);
  });

  it("checks root-targeted modules for placeholder markers while honoring fenced code blocks and inline disables", () => {
    const cwd = copyFixture();
    const modPath = path.join(cwd, ".ai/context/modules/010-context-system.md");
    const original = fs.readFileSync(modPath, "utf8");

    // Placeholder inside fenced code block -> NOT flagged
    fs.writeFileSync(modPath, `${original}\n\`\`\`ts\n// TODO: inside fence\n\`\`\`\n`, "utf8");
    let ctx = loadFixtureContext(cwd);
    expect(lintContent(cwd, ctx.manifest, ctx.scopeManifest, ctx.modules).suggestions).toEqual([]);

    // Placeholder outside fence -> FLAGGED
    fs.writeFileSync(modPath, `${original}\nTODO: document architecture\n`, "utf8");
    ctx = loadFixtureContext(cwd);
    expect(lintContent(cwd, ctx.manifest, ctx.scopeManifest, ctx.modules).suggestions).toEqual(
      expect.arrayContaining([
        expect.stringContaining(".ai/context/modules/010-context-system.md: contains placeholder markers"),
      ]),
    );

    // Inline disable for placeholders -> suppressed
    fs.writeFileSync(
      modPath,
      `${original}\n<!-- ai-context-lint-disable placeholders -->\nTODO: intentionally ignored\n`,
      "utf8",
    );
    ctx = loadFixtureContext(cwd);
    expect(lintContent(cwd, ctx.manifest, ctx.scopeManifest, ctx.modules).suggestions).toEqual([]);
  });
});

describe("doctor high-signal diagnostics", () => {
  const dirs: string[] = [];
  function makeTmp(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "aickit-doctor-"));
    dirs.push(d);
    return d;
  }
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("detects broken links, orphaned sources, oversized skills, empty-emission excludeAgents, missing child_agents_md, and stale schemas", () => {
    const cwd = makeTmp();
    writeUtf8(
      path.join(cwd, ".ai/context/modules/010-overview.md"),
      [
        "---",
        "id: overview",
        "targets: [root]",
        "order: 10",
        "---",
        "# Overview",
        "",
        "See [missing doc](./does-not-exist.md) for details.",
        "```md",
        "[ignored-inside-fence](./also-missing.md)",
        "```",
      ].join("\n"),
    );
    writeUtf8(
      path.join(cwd, ".ai/rules/api.md"),
      "# API\n- rule 1\n- rule 2\n- rule 3\n## Verification\n- test\n## Gotchas\n- watch out\n",
    );
    writeUtf8(path.join(cwd, ".ai/rules/unused-orphan.md"), "# Unused\n");
    writeUtf8(
      path.join(cwd, ".ai/context/scopes.json"),
      JSON.stringify({
        version: 1,
        scopes: [
          {
            id: "api",
            codexTarget: "api",
            includes: [".ai/rules/api.md"],
            codexAgents: ["apps/api/AGENTS.md"],
            claudeMemories: ["apps/api/CLAUDE.md"],
          },
        ],
      }),
    );
    writeUtf8(
      path.join(cwd, ".ai/skills/big-skill/SKILL.md"),
      [
        "---",
        "name: big-skill",
        "description: Big skill",
        "---",
        "See `references/missing.md`.",
        ...Array.from({ length: 20 }, (_, i) => `Line ${i}`),
      ].join("\n"),
    );
    writeUtf8(
      path.join(cwd, ".ai/skills/excluded-skill/SKILL.md"),
      "---\nname: excluded-skill\ndescription: Hidden\nexcludeAgents: [agents, claude]\n---\n\n# Hidden\n",
    );
    writeUtf8(
      path.join(cwd, ".ai/context/schemas/manifest.schema.json"),
      JSON.stringify({ stale: true }),
    );
    writeUtf8(
      path.join(cwd, ".codex/config.toml"),
      "project_doc_max_bytes = 65536\n",
    );
    writeUtf8(
      path.join(cwd, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md", api: "apps/api/AGENTS.md" },
        skills: { source: ".ai/skills", mirrors: [".agents/skills", ".claude/skills"] },
        doctor: { maxSkillLines: 10 },
      }),
    );

    buildAll(cwd);
    const res = doctor(cwd);
    expect(res.issues).toEqual([]);
    const notes = res.suggestions.join("\n");
    expect(notes).toContain("broken link './does-not-exist.md'");
    expect(notes).not.toContain("also-missing.md");
    expect(notes).toContain("broken skill resource reference 'references/missing.md'");
    expect(notes).toContain("Orphaned source file: .ai/rules/unused-orphan.md");
    expect(notes).toContain("SKILL.md has");
    expect(notes).toContain("excludeAgents excludes all configured mirrors");
    expect(notes).toContain("child_agents_md = true");
    expect(notes).toContain("Stale schema file .ai/context/schemas/manifest.schema.json");
  });

  it("deduplicates skill-mirror issues and build hints between verifyAll and doctor", () => {
    const cwd = makeTmp();
    writeUtf8(
      path.join(cwd, ".ai/context/modules/010-overview.md"),
      "---\nid: overview\ntargets: [root]\norder: 10\n---\n# Overview\n",
    );
    writeUtf8(path.join(cwd, ".ai/context/scopes.json"), JSON.stringify({ version: 1, scopes: [] }));
    writeUtf8(
      path.join(cwd, ".ai/skills/demo/SKILL.md"),
      "---\nname: demo\ndescription: demo\n---\n# Demo\n",
    );
    writeUtf8(
      path.join(cwd, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md" },
        skills: { source: ".ai/skills", mirrors: [".agents/skills"] },
      }),
    );

    const res = doctor(cwd);
    const missingCount = res.issues.filter((i) => i.includes("Skill mirror missing")).length;
    expect(missingCount).toBe(1);
    const uniqueIssues = new Set(res.issues);
    expect(uniqueIssues.size).toBe(res.issues.length);
  });

  it("ignores inline backtick markdown links in findBrokenLinks while still flagging real links with inline-code labels", () => {
    const cwd = makeTmp();
    writeUtf8(
      path.join(cwd, ".ai/context/modules/010-overview.md"),
      [
        "---",
        "id: overview",
        "targets: [root]",
        "order: 10",
        "---",
        "# Overview",
        "",
        "Example syntax: `[label](does-not-exist.md)` and ``[double](also-missing.md)``.",
        "Real broken link with code label: [`api.ts`](./real-missing.md).",
      ].join("\n"),
    );
    writeUtf8(path.join(cwd, ".ai/context/scopes.json"), JSON.stringify({ version: 1, scopes: [] }));
    writeUtf8(
      path.join(cwd, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md" },
      }),
    );

    const { manifest, scopeManifest, modules } = loadFixtureContext(cwd);
    const broken = findBrokenLinks(cwd, manifest, scopeManifest, modules, []);
    expect(broken).toEqual([
      ".ai/context/modules/010-overview.md: broken link './real-missing.md'",
    ]);
  });

  it("excludes generated doc files and scope-referenced nested module files in findOrphanedSources", () => {
    const cwd = makeTmp();
    writeUtf8(
      path.join(cwd, ".ai/context/modules/010-overview.md"),
      "---\nid: overview\ntargets: [root]\norder: 10\n---\n# Overview\n",
    );
    // Nested inside modulesDir, one referenced by scopes.json and one genuinely orphaned
    writeUtf8(path.join(cwd, ".ai/context/modules/scopes/api.md"), "# API\n");
    writeUtf8(path.join(cwd, ".ai/context/modules/scopes/unused.md"), "# Unused\n");
    // Scope include sitting in the same directory as generated AGENTS.md / CLAUDE.md / overrides
    writeUtf8(path.join(cwd, "apps/web/web-rules.md"), "# Web\n");
    writeUtf8(path.join(cwd, "apps/web/AGENTS.override.md"), "# Override\n");
    writeUtf8(path.join(cwd, "apps/web/CLAUDE.override.md"), "# Override\n");
    writeUtf8(path.join(cwd, "apps/web/CUSTOM_GEN.md"), "# Custom Generated\n");
    writeUtf8(
      path.join(cwd, ".ai/context/scopes.json"),
      JSON.stringify({
        version: 1,
        scopes: [
          {
            id: "api",
            codexTarget: "api",
            includes: [".ai/context/modules/scopes/api.md"],
            codexAgents: ["apps/api/AGENTS.md"],
            claudeMemories: ["apps/api/CLAUDE.md"],
          },
          {
            id: "web",
            codexTarget: "web",
            includes: ["apps/web/web-rules.md"],
            codexAgents: ["apps/web/AGENTS.md"],
            claudeMemories: ["apps/web/CLAUDE.md"],
          },
        ],
      }),
    );
    writeUtf8(
      path.join(cwd, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: {
          root: "AGENTS.md",
          api: "apps/api/AGENTS.md",
          web: "apps/web/AGENTS.md",
        },
      }),
    );

    buildAll(cwd);
    const { manifest, scopeManifest } = loadFixtureContext(cwd);
    const orphans = findOrphanedSources(
      cwd,
      manifest,
      scopeManifest,
      new Set(["apps/web/CUSTOM_GEN.md"]),
    );

    expect(orphans).toEqual([
      "Orphaned module file: .ai/context/modules/scopes/unused.md (nested inside .ai/context/modules — loadModules only reads direct *.md files)",
    ]);
  });
});

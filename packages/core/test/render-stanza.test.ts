import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildRootAgents, buildClaudeRoot, collectGeneratedOutputs } from "../src/render.js";
import { buildAll, diffGenerated } from "../src/engine.js";
import type { ContextModule, Manifest, ScopeManifest } from "../src/types.js";

const baseManifest: Manifest = {
  version: 1,
  modulesDir: ".ai/context/modules",
  scopesFile: ".ai/context/scopes.json",
  targets: { root: "AGENTS.md" },
};

const modules: ContextModule[] = [
  {
    id: "overview",
    targets: ["root"],
    order: 10,
    body: "# Overview\n\nSome content.\n\n## Details\n\n```sh\n# bash comment\n```",
    sourcePath: ".ai/context/modules/010-overview.md",
  },
];

describe("kit-awareness stanza & configurable headers", () => {
  it("is absent from AGENTS.md when manifest.skills is undefined", () => {
    const out = buildRootAgents(baseManifest, modules);
    expect(out).not.toContain("ai-context-kit");
    expect(out).not.toContain("Working in this repo");
  });

  it("is present in AGENTS.md when manifest.skills is defined", () => {
    const manifest: Manifest = {
      ...baseManifest,
      skills: { source: ".ai/skills", mirrors: [".agents/skills", ".claude/skills"], metaSkill: true },
    };
    const out = buildRootAgents(manifest, modules);
    expect(out).toContain("ai-context-kit");
    expect(out).toContain("Working in this repo");
    expect(out).toContain("ai-context build");
  });

  it("is present in CLAUDE.md when manifest.skills is defined", () => {
    const manifest: Manifest = {
      ...baseManifest,
      claudeOutput: "CLAUDE.md",
      skills: { source: ".ai/skills", mirrors: [".agents/skills", ".claude/skills"], metaSkill: true },
    };
    const out = buildClaudeRoot(manifest, modules);
    expect(out).toContain("ai-context-kit");
  });

  it("dynamically builds generated file list from actual manifest & scope outputs", () => {
    const manifest: Manifest = {
      ...baseManifest,
      claudeOutput: false,
      skills: { source: ".ai/skills", mirrors: [".agents/skills"], metaSkill: true },
      mcp: { registry: ".ai/mcp.json", clients: ["codex"] },
    };
    const scopeManifest: ScopeManifest = { version: 1, scopes: [] };
    const out = buildRootAgents(manifest, modules, "", scopeManifest);
    expect(out).toContain("Generated files are: AGENTS.md, .agents/skills/*, .codex/config.toml.");
    expect(out).not.toContain("CLAUDE.md");
    expect(out).not.toContain(".claude/rules/*.md");
    expect(out).not.toContain(".mcp.json");
  });

  it("includes .claude/rules/*.md ONLY when a scope declares claudeRuleFile, not merely when claudeRulesDir is set", () => {
    const manifest: Manifest = {
      ...baseManifest,
      skills: { source: ".ai/skills", mirrors: [".agents/skills"], metaSkill: true },
    };
    const dirOnlyScopeManifest: ScopeManifest = {
      version: 1,
      claudeRulesDir: ".claude/rules",
      scopes: [
        {
          id: "api",
          codexTarget: "api",
          includes: [".ai/rules/api.md"],
          codexAgents: ["apps/api/AGENTS.md"],
          claudeMemories: ["apps/api/CLAUDE.md"],
        },
      ],
    };
    expect(buildRootAgents(manifest, modules, "", dirOnlyScopeManifest)).not.toContain(
      ".claude/rules/*.md",
    );
    expect(buildClaudeRoot(manifest, modules, "", dirOnlyScopeManifest)).not.toContain(
      ".claude/rules/*.md",
    );

    const withRuleFileScopeManifest: ScopeManifest = {
      version: 1,
      claudeRulesDir: ".claude/rules",
      scopes: [
        {
          id: "app",
          claudeRuleFile: "app-core.md",
          claudePaths: ["src/**"],
          claudeIncludes: [".ai/rules/app-core.md"],
        },
      ],
    };
    expect(buildRootAgents(manifest, modules, "", withRuleFileScopeManifest)).toContain(
      ".claude/rules/*.md",
    );
    expect(buildClaudeRoot(manifest, modules, "", withRuleFileScopeManifest)).toContain(
      ".claude/rules/*.md",
    );
  });

  it("honors manifest.skills.metaSkill: false by omitting full kit-awareness stanza, while still honoring explicit kitNotice: 'compact'", () => {
    const defaultOffManifest: Manifest = {
      ...baseManifest,
      skills: { source: ".ai/skills", mirrors: [".agents/skills"], metaSkill: false },
    };
    expect(buildRootAgents(defaultOffManifest, modules)).not.toContain("Working in this repo");
    expect(buildClaudeRoot(defaultOffManifest, modules)).not.toContain("Working in this repo");

    const explicitFullOffManifest: Manifest = {
      ...defaultOffManifest,
      headers: { kitNotice: "full" },
    };
    expect(buildRootAgents(explicitFullOffManifest, modules)).not.toContain("Working in this repo");

    const explicitCompactManifest: Manifest = {
      ...defaultOffManifest,
      headers: { kitNotice: "compact", buildCommand: "pnpm context:build" },
    };
    const agentsCompact = buildRootAgents(explicitCompactManifest, modules);
    expect(agentsCompact).toContain("> Generated by ai-context-kit from `.ai/`");
    expect(agentsCompact).toContain("`pnpm context:build`");
    expect(agentsCompact).not.toContain("/ai-context-kit");

    const claudeCompact = buildClaudeRoot(explicitCompactManifest, modules);
    expect(claudeCompact).toContain("> Generated by ai-context-kit from `.ai/`");
    expect(claudeCompact).not.toContain("/ai-context-kit");
  });

  it("supports manifest.headers: compact, false, claudeNotes: false, buildCommand", () => {
    const compactManifest: Manifest = {
      ...baseManifest,
      skills: { source: ".ai/skills", mirrors: [".agents/skills"], metaSkill: true },
      headers: {
        kitNotice: "compact",
        claudeNotes: false,
        buildCommand: "pnpm context:build",
      },
    };
    const agents = buildRootAgents(compactManifest, modules);
    expect(agents).toContain("Build: pnpm context:build");
    expect(agents).toContain(
      "> Generated by ai-context-kit from `.ai/`. Edit sources there and run `pnpm context:build` (AGENTS.md, CLAUDE.md, .agents/skills/*).\n",
    );
    expect(agents).not.toContain("—");
    expect(agents).toContain("`pnpm context:build`");
    expect(agents).not.toContain("## Working in this repo");

    const claude = buildClaudeRoot(compactManifest, modules);
    expect(claude).not.toContain("## Claude-Specific Notes");
    expect(claude).toContain("`pnpm context:build`");

    const offManifest: Manifest = {
      ...compactManifest,
      headers: { kitNotice: false },
    };
    expect(buildRootAgents(offManifest, modules)).not.toContain("ai-context-kit");
  });

  it("avoids H1-inside-H2 nesting in buildClaudeRoot while keeping code blocks untouched", () => {
    const claude = buildClaudeRoot(baseManifest, modules);
    expect(claude).toContain("## Shared Canonical Context (Inlined)");
    expect(claude).toContain("### Overview");
    expect(claude).toContain("#### Details");
    expect(claude).not.toContain("\n# Overview\n");
    expect(claude).toContain("# bash comment");
  });

  it("handles CommonMark 4-backtick nested fences and inline triple-backtick spans in demoteHeadingsForSection", () => {
    const trickyModules: ContextModule[] = [
      {
        id: "fences",
        targets: ["root"],
        order: 10,
        body: [
          "# Outer Title",
          "",
          "````markdown",
          "```bash",
          "# shell comment",
          "```",
          "# still inside four-backtick fence",
          "````",
          "",
          "```inline``` text",
          "",
          "## Heading After Inline",
        ].join("\n"),
        sourcePath: ".ai/context/modules/010-fences.md",
      },
    ];
    const claude = buildClaudeRoot(baseManifest, trickyModules);
    expect(claude).toContain("### Outer Title");
    // Lines inside the 4-backtick fence (including after the inner 3-backtick closer) must stay untouched
    expect(claude).toContain("\n# shell comment\n");
    expect(claude).toContain("\n# still inside four-backtick fence\n");
    // ```inline``` text must NOT open a fence, so ## Heading After Inline must be demoted
    expect(claude).toContain("\n#### Heading After Inline\n");

    const inlineOnlyModules: ContextModule[] = [
      {
        id: "inline-only",
        targets: ["root"],
        order: 10,
        body: "```inline``` text\n\n## Heading",
        sourcePath: ".ai/context/modules/010-inline.md",
      },
    ];
    const claudeInline = buildClaudeRoot(baseManifest, inlineOnlyModules);
    expect(claudeInline).toContain("\n### Heading\n");
  });

  it("uses actual manifest.modulesDir and scopesFile in Source headers", () => {
    const custom: Manifest = {
      version: 1,
      modulesDir: ".context/mods",
      scopesFile: ".context/scopes.custom.json",
      targets: { root: "AGENTS.md" },
    };
    expect(buildRootAgents(custom, modules)).toContain("Source: .context/mods/*.md");
    expect(buildClaudeRoot(custom, modules)).toContain("Source: .context/scopes.custom.json");
  });
});

describe("claudeOutput disabling, scopedIntro, and renamed root orphan detection", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aickit-render-"));
    fs.mkdirSync(path.join(tmp, ".ai/context/modules"), { recursive: true });
    fs.mkdirSync(path.join(tmp, ".ai/rules"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".ai/context/modules/010-overview.md"),
      "---\nid: overview\ntargets: [root]\norder: 10\n---\n\n# Overview\n\nBody.\n",
    );
    fs.writeFileSync(path.join(tmp, ".ai/rules/api.md"), "# API\n\nRules here.\n");
    fs.writeFileSync(
      path.join(tmp, ".ai/context/scopes.json"),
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
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("disables root CLAUDE.md when claudeOutput is null or false", () => {
    const scopeManifest: ScopeManifest = { version: 1, scopes: [] };
    const outNull = collectGeneratedOutputs(
      tmp,
      { ...baseManifest, claudeOutput: null },
      scopeManifest,
      modules,
    );
    expect(outNull.map((o) => o.path)).toEqual(["AGENTS.md"]);

    const outFalse = collectGeneratedOutputs(
      tmp,
      { ...baseManifest, claudeOutput: false },
      scopeManifest,
      modules,
    );
    expect(outFalse.map((o) => o.path)).toEqual(["AGENTS.md"]);
  });

  it("omits scoped boilerplate intro when headers.scopedIntro is false", () => {
    fs.writeFileSync(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md", api: "apps/api/AGENTS.md" },
        headers: { scopedIntro: false },
      }),
    );
    buildAll(tmp);
    const scopedAgents = fs.readFileSync(path.join(tmp, "apps/api/AGENTS.md"), "utf8");
    const scopedClaude = fs.readFileSync(path.join(tmp, "apps/api/CLAUDE.md"), "utf8");
    expect(scopedAgents).not.toContain("# Scoped Agent Context (Generated)");
    expect(scopedClaude).not.toContain("# Scoped Claude Instructions");
    expect(scopedAgents).toContain("# API");
  });

  it("catches renamed root AGENTS.md as an orphan via GENERATED FILE header marker", () => {
    fs.writeFileSync(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "AGENTS.md", api: "apps/api/AGENTS.md" },
      }),
    );
    buildAll(tmp);

    // Rename root target from AGENTS.md to ROOT_AGENTS.md
    fs.writeFileSync(
      path.join(tmp, ".ai/context/manifest.json"),
      JSON.stringify({
        version: 1,
        modulesDir: ".ai/context/modules",
        scopesFile: ".ai/context/scopes.json",
        targets: { root: "ROOT_AGENTS.md", api: "apps/api/AGENTS.md" },
      }),
    );
    const diff = diffGenerated(tmp);
    expect(diff.items).toEqual(
      expect.arrayContaining([
        { path: "AGENTS.md", type: "delete" },
        { path: "ROOT_AGENTS.md", type: "create" },
      ]),
    );
    const res = buildAll(tmp, { removeOrphans: true });
    expect(res.removed).toContain("AGENTS.md");
    expect(fs.existsSync(path.join(tmp, "AGENTS.md"))).toBe(false);
  });
});

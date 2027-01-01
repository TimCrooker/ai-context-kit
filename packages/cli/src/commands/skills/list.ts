import process from "node:process";
import path from "node:path";
import {
  discoverSkills,
  formatContextError,
  inspectSkillMirror,
  loadManifest,
  planSkillMirrors,
} from "@timothycrooker/ai-context-core";

interface ListOptions {
  json?: boolean;
}

type CliMirrorState = "symlink" | "copy" | "missing" | "conflict";

function mapInspectionState(
  status: ReturnType<typeof inspectSkillMirror>["status"],
): CliMirrorState {
  switch (status) {
    case "ok-symlink":
    case "wrong-target":
      return "symlink";
    case "ok-copy":
    case "stale-copy":
      return "copy";
    case "missing":
      return "missing";
    case "conflict":
      return "conflict";
  }
}

export function runSkillsList(opts: ListOptions): void {
  try {
    const cwd = process.cwd();
    const manifest = loadManifest(cwd);
    if (!manifest.skills) {
      if (opts.json) {
        console.log(JSON.stringify({ skills: [] }, null, 2));
      } else {
        console.log("No skills configured (manifest.skills absent).");
      }
      return;
    }

    const skills = discoverSkills(cwd, manifest.skills.source);
    const plans = planSkillMirrors(cwd, manifest, skills);

    const skillRows = skills.map((s) => {
      const skillPlans = plans.filter((p) => p.source === s.dir);
      const mirrorStatus = skillPlans.map((p) => {
        const inspected = inspectSkillMirror(cwd, p);
        return {
          path: inspected.relPath,
          state: mapInspectionState(inspected.status),
        };
      });
      return {
        name: s.name,
        description: s.frontmatter.description,
        scope: s.frontmatter.scope ?? [],
        agents: s.frontmatter.agents ?? null,
        excludeAgents: s.frontmatter.excludeAgents ?? null,
        source: path.relative(cwd, s.dir).split(path.sep).join("/"),
        mirrors: mirrorStatus,
      };
    });

    if (opts.json) {
      console.log(JSON.stringify({ skills: skillRows }, null, 2));
      return;
    }

    for (const skill of skillRows) {
      const scopeTag =
        skill.scope.length === 0 ? "[root]" : `[${skill.scope.join(",")}]`;
      const agentTag = skill.agents
        ? ` [agents: ${skill.agents.join(",")}]`
        : skill.excludeAgents
          ? ` [agents: not ${skill.excludeAgents.join(",")}]`
          : "";
      console.log(`${skill.name} ${scopeTag}${agentTag}`);
      console.log(`  ${skill.description}`);
      console.log(`  source: ${skill.source}`);
      for (const m of skill.mirrors) {
        console.log(`  ${m.state}: ${m.path}`);
      }
      console.log("");
    }
  } catch (error) {
    console.error(formatContextError(error));
    process.exit(1);
  }
}

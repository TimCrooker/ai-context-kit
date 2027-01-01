import process from "node:process";
import {
  buildAll,
  diffGenerated,
  doctor,
  formatContextError,
  initProject,
  lintConfig,
  verifyAll
} from "@timothycrooker/ai-context-core";
import { detectTemplate, getTemplate, listTemplates } from "@timothycrooker/ai-context-templates";
import { Command } from "commander";
import { resolveCliVersion } from "./version.js";
import { registerSkillsCommand } from "./commands/skills/index.js";
import { registerMigrateCommand } from "./commands/migrate/index.js";
import { registerMcpCommand } from "./commands/mcp/index.js";

const program = new Command();

program
  .name("ai-context")
  .description("Generate and verify shared Codex + Claude context files")
  .version(resolveCliVersion());

registerSkillsCommand(program);
registerMigrateCommand(program);
registerMcpCommand(program);

program
  .command("init")
  .description("Initialize context scaffolding")
  .option("--template <name>", "template name (auto-detected if omitted)", "auto")
  .option("--force", "overwrite existing files", false)
  .option("--upgrade", "upgrade existing repo (migrate manifest, update schemas, add missing files)", false)
  .option("--refresh-meta-skill", "refresh bundled ai-context-kit and ai-context-migrate skills", false)
  .action((opts: { template: string; force: boolean; upgrade: boolean; refreshMetaSkill: boolean }) => {
    try {
      const templateName = opts.template === "auto" ? detectTemplate(process.cwd()) : opts.template;
      const template = getTemplate(templateName);
      const written = initProject(process.cwd(), template, {
        force: Boolean(opts.force),
        upgrade: Boolean(opts.upgrade),
        refreshMetaSkill: Boolean(opts.refreshMetaSkill),
      });
      for (const file of written) {
        console.log(`created: ${file}`);
      }
      console.log(`Initialized template '${template.name}'`);
    } catch (error) {
      console.error(formatContextError(error));
      process.exit(1);
    }
  });

program
  .command("templates")
  .description("List available templates")
  .action(() => {
    for (const name of listTemplates()) {
      console.log(name);
    }
  });

program
  .command("build")
  .description("Generate context outputs")
  .option("--manifest <path>", "path to manifest.json")
  .option("--check", "fail if outputs would change", false)
  .option("--dry-run", "calculate without writing files", false)
  .option("--remove-orphans", "remove generated files no longer managed", false)
  .action((opts: { manifest?: string; check: boolean; dryRun: boolean; removeOrphans: boolean }) => {
    try {
      const result = buildAll(process.cwd(), {
        manifestPath: opts.manifest,
        check: Boolean(opts.check),
        dryRun: Boolean(opts.dryRun),
        removeOrphans: Boolean(opts.removeOrphans)
      });

      for (const warning of result.warnings) {
        console.warn(`warning: ${warning}`);
      }

      for (const file of result.written) {
        console.log(`${opts.check || opts.dryRun ? "would write" : "wrote"}: ${file}`);
      }
      for (const file of result.removed) {
        console.log(`${opts.check || opts.dryRun ? "would remove" : "removed"}: ${file}`);
      }

      if (!result.upToDate && opts.check) {
        console.error("Generated files are not up to date");
        process.exit(1);
      }

      console.log(
        result.upToDate ? "Context outputs are up to date" : "Context outputs generated successfully"
      );
    } catch (error) {
      console.error(formatContextError(error));
      process.exit(1);
    }
  });

program
  .command("verify")
  .description("Verify configuration, generated outputs, and budget checks")
  .option("--manifest <path>", "path to manifest.json")
  .option("--strict-codex-config", "require .codex/config.toml with project_doc_max_bytes", false)
  .action((opts: { manifest?: string; strictCodexConfig: boolean }) => {
    const result = verifyAll(process.cwd(), {
      manifestPath: opts.manifest,
      strictCodexConfig: Boolean(opts.strictCodexConfig)
    });

    for (const warning of result.warnings) {
      console.warn(`warning: ${warning}`);
    }

    if (result.budgetReport) {
      for (const entry of result.budgetReport.entries) {
        console.log(
          `${entry.docName} budget: worst ${entry.worst.directory}=${entry.worst.totalBytes}/${entry.maxBytes}`
        );
      }
    }

    if (!result.ok) {
      for (const error of result.errors) {
        console.error(`error: ${error}`);
      }
      process.exit(1);
    }

    console.log("Context verify passed");
  });

program
  .command("diff")
  .description("Show pending generated file changes")
  .option("--manifest <path>", "path to manifest.json")
  .action((opts: { manifest?: string }) => {
    try {
      const report = diffGenerated(process.cwd(), { manifestPath: opts.manifest });
      if (report.items.length === 0) {
        console.log("No generated changes");
        return;
      }
      for (const item of report.items) {
        console.log(`${item.type}: ${item.path}`);
      }
      process.exitCode = 1;
    } catch (error) {
      console.error(formatContextError(error));
      process.exit(1);
    }
  });

program
  .command("doctor")
  .description("Diagnose common configuration issues")
  .option("--manifest <path>", "path to manifest.json")
  .action((opts: { manifest?: string }) => {
    const result = doctor(process.cwd(), opts.manifest);
    if (result.issues.length === 0) {
      console.log("No issues detected");
      for (const suggestion of result.suggestions) {
        console.log(`note: ${suggestion}`);
      }
      return;
    }

    for (const issue of result.issues) {
      console.error(`issue: ${issue}`);
    }
    for (const suggestion of result.suggestions) {
      console.log(`suggestion: ${suggestion}`);
    }
    process.exit(1);
  });

program
  .command("lint-config")
  .description("Validate manifest, scope wiring, and modules")
  .option("--manifest <path>", "path to manifest.json")
  .action((opts: { manifest?: string }) => {
    const result = lintConfig(process.cwd(), opts.manifest);
    if (!result.ok) {
      for (const error of result.errors) {
        console.error(`error: ${error}`);
      }
      process.exit(1);
    }
    console.log("Config lint passed");
  });

program.parseAsync(process.argv).catch((error) => {
  console.error(formatContextError(error));
  process.exit(1);
});

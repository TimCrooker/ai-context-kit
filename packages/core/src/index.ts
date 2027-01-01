export type {
  AgentKind,
  BudgetsManifestBlock,
  BuildOptions,
  BuildResult,
  BudgetChainEntry,
  BudgetReport,
  BudgetSummary,
  CodexManifestBlock,
  ContextModule,
  DiffItem,
  DiffReport,
  DoctorManifestBlock,
  DoctorRulesConfig,
  HeadersManifestBlock,
  InitOptions,
  Manifest,
  McpClientId,
  McpCodexOptions,
  McpManifestBlock,
  McpRegistry,
  McpServer,
  McpTransport,
  ScopeDefinition,
  ScopeManifest,
  SkillFrontmatter,
  SkillMirrorPlan,
  SkillMirrorState,
  SkillSource,
  SkillsManifestBlock,
  Template,
  TemplateFile,
  VerifyOptions,
  VerifyResult,
} from "./types.js";

export type { ContextErrorCode } from "./errors.js";
export { ContextError, formatContextError, isContextError } from "./errors.js";
export { loadManifest, loadModules, loadScopeManifest, resolveScopeIncludes } from "./config.js";
export { buildAll, diffGenerated, doctor, initProject, lintConfig, verifyAll } from "./engine.js";
export {
  computeDocChainBudget,
  computeMaxDocChainBytes,
  parseProjectDocMaxBytes,
} from "./budget.js";
export type { DocChainBudgetOptions } from "./budget.js";
export {
  CODEX_CONFIG_PATH,
  LEGACY_CODEX_MCP_PATH,
  CODEX_MCP_FENCE_BEGIN,
  CODEX_MCP_FENCE_END,
  parseTomlDocument,
  parseTopLevelProjectDocMaxBytes,
  hasChildAgentsMdEnabled,
  createDefaultCodexConfig,
  mergeCodexMcpBlock,
  upsertTopLevelProjectDocMaxBytes,
  isLegacyCodexMcpFile,
  extractCodexMcpSecretCandidates,
} from "./codex-config.js";
export {
  lintContent,
  findBrokenLinks,
  findOrphanedSources,
  analyzeSkillHealth,
  computeSkillFrontmatterBytes,
  isPointerSlice,
  stripFencedCodeBlocks,
} from "./content-lint.js";
export type { ContentLintResult, SkillHealthReport } from "./content-lint.js";
export {
  SKILL_NAME_PATTERN,
  MAX_SKILL_NAME_LENGTH,
  COPY_MIRROR_MARKER_FILE,
  isValidSkillName,
  parseSkillFrontmatter,
  discoverSkills,
  planSkillMirrors,
  applySkillMirrors,
  findOrphanedSkillMirrors,
  inspectSkillMirror,
  inspectSkillMirrors,
  readCopyMirrorMarker,
  isCopyMirrorCurrent,
  computeDirDigest,
  createMirrorSymlink,
  createMirrorCopy,
  computeSymlinkTarget,
  mirrorAgentId,
} from "./skills.js";
export type {
  ApplyMirrorOptions,
  ApplyMirrorResult,
  CopyMirrorMarker,
  SkillMirrorInspection,
  SkillMirrorInspectionStatus,
} from "./skills.js";

export {
  classifyEntry,
  computeAction,
  generateMigrationPlan,
  writePlan,
  readPlan,
  checkApplyPreconditions,
  executeMoveDir,
  executePromoteBareMd,
  executeConsolidateSymlink,
  applyPlan,
  MIGRATE_PLAN_REL_PATH,
} from "./migrate.js";

export type { ApplyPlanOptions, ApplyPlanReport } from "./migrate.js";

export {
  parseMcpRegistry,
  loadMcpRegistry,
  planMcpOutputs,
  scanGeneratedMcpSecrets,
  isSecretLiteralValue,
  hasUrlSecretLiteral,
  resolveSkillLink,
  renderMcpCatalog,
} from "./mcp.js";
export type { PlanMcpOptions } from "./mcp.js";
export { getAdapter, allClients, MANAGED_JSON_KEY, MANAGED_MARKER } from "./mcp-adapters/index.js";
export type { McpAdapter, McpRenderOptions } from "./mcp-adapters/index.js";
export { renderCodexMcpTables } from "./mcp-adapters/codex.js";

import fs from "node:fs";
import path from "node:path";
import { AI_CONTEXT_DEFAULT_MAX_BYTES } from "@timothycrooker/ai-context-config";
import { ContextError } from "./errors.js";

export const CODEX_CONFIG_PATH = ".codex/config.toml";
export const LEGACY_CODEX_MCP_PATH = ".codex/mcp.toml";
export const CODEX_MCP_FENCE_BEGIN =
  "# BEGIN ai-context:mcp (do not edit; generated from .ai/mcp.json)";
export const CODEX_MCP_FENCE_END = "# END ai-context:mcp";

const FENCE_BEGIN_RE = /^\s*#\s*BEGIN ai-context:mcp\b/;
const FENCE_END_RE = /^\s*#\s*END ai-context:mcp\b/;
const LEGACY_STANDALONE_RE = /^\s*#\s*ai-context:\s*do not edit;\s*generated from\b/;

export interface TomlTableHeader {
  path: string[];
  lineIndex: number;
  inFence: boolean;
}

export interface TomlAssignment {
  /** Full effective table path (current [table] + any dotted key prefix). */
  section: string[];
  /** Final leaf key name. */
  key: string;
  /** Raw trimmed value with trailing comment stripped. */
  rawValue: string;
  lineIndex: number;
  inFence: boolean;
}

export interface TomlFenceRange {
  startLine: number;
  endLine: number;
}

export interface ParsedTomlDocument {
  lines: string[];
  tableHeaders: TomlTableHeader[];
  assignments: TomlAssignment[];
  fence: TomlFenceRange | null;
}

type MultilineState = null | '"""' | "'''";

function stripTomlCommentAndAdvance(
  line: string,
  state: MultilineState,
): { code: string; nextState: MultilineState } {
  let current: MultilineState = state;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;

    if (current === '"""') {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (line.startsWith('"""', i)) {
        // Per TOML spec, up to 2 quotes may immediately precede the closing `"""`
        // (consuming 3–5 consecutive quotes cleanly).
        let runEnd = i + 3;
        while (runEnd < line.length && line[runEnd] === '"' && runEnd - i < 5) {
          runEnd++;
        }
        current = null;
        i = runEnd - 1;
      }
      continue;
    }

    if (current === "'''") {
      if (line.startsWith("'''", i)) {
        let runEnd = i + 3;
        while (runEnd < line.length && line[runEnd] === "'" && runEnd - i < 5) {
          runEnd++;
        }
        current = null;
        i = runEnd - 1;
      }
      continue;
    }

    if (inDouble) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }

    if (line.startsWith('"""', i)) {
      current = '"""';
      i += 2;
      continue;
    }
    if (line.startsWith("'''", i)) {
      current = "'''";
      i += 2;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "#") {
      return { code: line.slice(0, i), nextState: current };
    }
  }

  return { code: line, nextState: current };
}

function unquoteTomlKeySegment(segment: string): string {
  const trimmed = segment.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseTomlDottedKey(raw: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inDouble) {
      current += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === ".") {
      segments.push(unquoteTomlKeySegment(current));
      current = "";
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    segments.push(unquoteTomlKeySegment(current));
  }
  return segments;
}

function findAssignmentEquals(code: string): number {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "=") {
      return i;
    }
  }
  return -1;
}

export function decodeTomlString(rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (
    trimmed.startsWith('"') &&
    trimmed.endsWith('"') &&
    !trimmed.startsWith('"""') &&
    trimmed.length >= 2
  ) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (
    trimmed.startsWith("'") &&
    trimmed.endsWith("'") &&
    !trimmed.startsWith("'''") &&
    trimmed.length >= 2
  ) {
    return trimmed.slice(1, -1);
  }
  return null;
}

export function parseTomlInlineTable(rawValue: string): Record<string, string> | null {
  const trimmed = rawValue.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return null;
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return {};

  const entries: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (inDouble) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth++;
      current += ch;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (ch === "," && depth === 0) {
      if (current.trim()) entries.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) entries.push(current.trim());

  const out: Record<string, string> = {};
  for (const item of entries) {
    const eq = findAssignmentEquals(item);
    if (eq === -1) continue;
    const key = unquoteTomlKeySegment(item.slice(0, eq));
    const val = decodeTomlString(item.slice(eq + 1));
    if (key && val !== null) {
      out[key] = val;
    }
  }
  return out;
}

export function parseTomlDocument(content: string): ParsedTomlDocument {
  const normalized = content.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  // Drop trailing empty element created by final newline so line indices map cleanly.
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const tableHeaders: TomlTableHeader[] = [];
  const assignments: TomlAssignment[] = [];

  let currentSection: string[] = [];
  let multiline: MultilineState = null;
  let fenceStart: number | null = null;
  let fenceEnd: number | null = null;
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (multiline === null) {
      if (FENCE_BEGIN_RE.test(line)) {
        if (fenceStart !== null) {
          throw new ContextError(
            "AICTX_CONFIG_INVALID",
            `Duplicate '# BEGIN ai-context:mcp' fence in ${CODEX_CONFIG_PATH}`,
          );
        }
        fenceStart = i;
        inFence = true;
        continue;
      }
      if (FENCE_END_RE.test(line)) {
        if (!inFence || fenceStart === null) {
          throw new ContextError(
            "AICTX_CONFIG_INVALID",
            `Unexpected '# END ai-context:mcp' without matching BEGIN in ${CODEX_CONFIG_PATH}`,
          );
        }
        fenceEnd = i;
        inFence = false;
        continue;
      }
    }

    const wasMultiline = multiline !== null;
    const { code, nextState } = stripTomlCommentAndAdvance(line, multiline);
    multiline = nextState;
    if (wasMultiline) {
      continue;
    }

    const trimmed = code.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith("[[") && trimmed.endsWith("]]")) {
      const tablePath = parseTomlDottedKey(trimmed.slice(2, -2));
      currentSection = tablePath;
      tableHeaders.push({ path: tablePath, lineIndex: i, inFence });
      continue;
    }

    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const tablePath = parseTomlDottedKey(trimmed.slice(1, -1));
      currentSection = tablePath;
      tableHeaders.push({ path: tablePath, lineIndex: i, inFence });
      continue;
    }

    const eqIndex = findAssignmentEquals(trimmed);
    if (eqIndex > 0) {
      const rawKey = trimmed.slice(0, eqIndex).trim();
      const rawValue = trimmed.slice(eqIndex + 1).trim();
      const keyParts = parseTomlDottedKey(rawKey);
      if (keyParts.length > 0) {
        const leafKey = keyParts[keyParts.length - 1]!;
        const effectiveSection = [...currentSection, ...keyParts.slice(0, -1)];
        assignments.push({
          section: effectiveSection,
          key: leafKey,
          rawValue,
          lineIndex: i,
          inFence,
        });
      }
    }
  }

  if (fenceStart !== null && fenceEnd === null) {
    throw new ContextError(
      "AICTX_CONFIG_INVALID",
      `Unclosed '# BEGIN ai-context:mcp' fence in ${CODEX_CONFIG_PATH}`,
    );
  }

  return {
    lines,
    tableHeaders,
    assignments,
    fence:
      fenceStart !== null && fenceEnd !== null
        ? { startLine: fenceStart, endLine: fenceEnd }
        : null,
  };
}

export function parseTopLevelProjectDocMaxBytes(content: string): number | null {
  let doc: ParsedTomlDocument;
  try {
    doc = parseTomlDocument(content);
  } catch {
    return null;
  }

  for (const assignment of doc.assignments) {
    if (assignment.section.length === 0 && assignment.key === "project_doc_max_bytes") {
      if (!/^\d+(?:_\d+)*$/.test(assignment.rawValue)) {
        return null;
      }
      const parsed = Number(assignment.rawValue.replace(/_/g, ""));
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
  }
  return null;
}

export function hasChildAgentsMdEnabled(content: string): boolean {
  let doc: ParsedTomlDocument;
  try {
    doc = parseTomlDocument(content);
  } catch {
    return false;
  }
  for (const assignment of doc.assignments) {
    if (
      assignment.section.length === 1 &&
      assignment.section[0] === "features" &&
      assignment.key === "child_agents_md"
    ) {
      return assignment.rawValue === "true";
    }
  }
  return false;
}

export function createDefaultCodexConfig(
  maxBytes = AI_CONTEXT_DEFAULT_MAX_BYTES,
): string {
  return [
    'project_root_markers = [".git"]',
    `project_doc_max_bytes = ${maxBytes}`,
    "",
    "[features]",
    "child_agents_md = true",
    "",
  ].join("\n");
}

function collapseSurroundingBlanks(before: string[], after: string[]): string[] {
  const left = [...before];
  while (left.length > 0 && left[left.length - 1]!.trim() === "") {
    left.pop();
  }
  const right = [...after];
  while (right.length > 0 && right[0]!.trim() === "") {
    right.shift();
  }
  if (left.length === 0) return right;
  if (right.length === 0) return left;
  return [...left, "", ...right];
}

function isLegacyStandaloneCodexConfig(lines: string[]): boolean {
  const firstNonEmpty = lines.find((line) => line.trim().length > 0);
  return firstNonEmpty !== undefined && LEGACY_STANDALONE_RE.test(firstNonEmpty);
}

function stripLegacyMcpContent(lines: string[]): string[] {
  const kept: string[] = [];
  let inMcpSection = false;
  let skippedLegacyMarker = false;

  for (const line of lines) {
    if (!skippedLegacyMarker && LEGACY_STANDALONE_RE.test(line)) {
      skippedLegacyMarker = true;
      continue;
    }
    const { code } = stripTomlCommentAndAdvance(line, null);
    const trimmed = code.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const inner =
        trimmed.startsWith("[[") && trimmed.endsWith("]]")
          ? trimmed.slice(2, -2)
          : trimmed.slice(1, -1);
      const tablePath = parseTomlDottedKey(inner);
      inMcpSection = tablePath[0] === "mcp_servers";
      if (inMcpSection) continue;
    }
    if (inMcpSection) continue;
    kept.push(line);
  }

  // Trim leading/trailing blank lines.
  while (kept.length > 0 && kept[0]!.trim() === "") kept.shift();
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();
  return kept;
}

function detectExternalMcpCollisions(
  doc: ParsedTomlDocument,
  managedServerNames: readonly string[],
): void {
  if (managedServerNames.length === 0) return;
  const managedSet = new Set(managedServerNames);

  for (const header of doc.tableHeaders) {
    if (header.inFence) continue;
    if (header.path[0] === "mcp_servers" && header.path[1] && managedSet.has(header.path[1])) {
      throw new ContextError(
        "AICTX_MCP_CONFIG_CONFLICT",
        `Manual [mcp_servers.${header.path[1]}] table in ${CODEX_CONFIG_PATH} collides with managed server '${header.path[1]}' from .ai/mcp.json. Remove the manual table or rename the server.`,
      );
    }
  }

  for (const assignment of doc.assignments) {
    if (assignment.inFence) continue;
    if (
      assignment.section.length === 1 &&
      assignment.section[0] === "mcp_servers" &&
      managedSet.has(assignment.key)
    ) {
      throw new ContextError(
        "AICTX_MCP_CONFIG_CONFLICT",
        `Manual mcp_servers.${assignment.key} setting in ${CODEX_CONFIG_PATH} collides with managed server '${assignment.key}' from .ai/mcp.json. Remove the manual setting or rename the server.`,
      );
    }
    if (
      assignment.section[0] === "mcp_servers" &&
      assignment.section[1] &&
      managedSet.has(assignment.section[1])
    ) {
      throw new ContextError(
        "AICTX_MCP_CONFIG_CONFLICT",
        `Manual mcp_servers.${assignment.section[1]} setting in ${CODEX_CONFIG_PATH} collides with managed server '${assignment.section[1]}' from .ai/mcp.json. Remove the manual setting or rename the server.`,
      );
    }
  }
}

export function mergeCodexMcpBlock(
  existingContent: string | null,
  managedMcpBody: string,
  managedServerNames: readonly string[],
  options?: { defaultMaxBytes?: number },
): string {
  const trimmedBody = managedMcpBody.trim();
  const fencedLines =
    trimmedBody.length > 0
      ? [CODEX_MCP_FENCE_BEGIN, ...trimmedBody.split("\n"), CODEX_MCP_FENCE_END]
      : [];

  // Case 1: .codex/config.toml does not exist yet
  if (existingContent === null) {
    const base = createDefaultCodexConfig(
      options?.defaultMaxBytes ?? AI_CONTEXT_DEFAULT_MAX_BYTES,
    ).trimEnd();
    if (fencedLines.length === 0) {
      return `${base}\n`;
    }
    return `${base}\n\n${fencedLines.join("\n")}\n`;
  }

  const doc = parseTomlDocument(existingContent);

  // Case 2: Existing fenced block -> replace in place (or remove cleanly if empty)
  if (doc.fence !== null) {
    detectExternalMcpCollisions(doc, managedServerNames);
    const before = doc.lines.slice(0, doc.fence.startLine);
    const after = doc.lines.slice(doc.fence.endLine + 1);

    if (fencedLines.length === 0) {
      const merged = collapseSurroundingBlanks(before, after);
      return merged.length > 0 ? `${merged.join("\n")}\n` : "";
    }

    const merged = [...before, ...fencedLines, ...after];
    return `${merged.join("\n")}\n`;
  }

  // Case 3: Legacy standalone file starting with "# ai-context: do not edit; generated from ..."
  if (isLegacyStandaloneCodexConfig(doc.lines)) {
    const preserved = stripLegacyMcpContent(doc.lines);
    if (fencedLines.length === 0) {
      return preserved.length > 0 ? `${preserved.join("\n")}\n` : "";
    }
    if (preserved.length === 0) {
      return `${fencedLines.join("\n")}\n`;
    }
    return `${preserved.join("\n")}\n\n${fencedLines.join("\n")}\n`;
  }

  // Case 4: Hand-maintained .codex/config.toml without fence
  detectExternalMcpCollisions(doc, managedServerNames);

  if (fencedLines.length === 0) {
    const normalized = existingContent.replace(/\r\n?/g, "\n");
    return normalized.endsWith("\n") ? normalized : `${normalized}\n`;
  }

  const baseLines = [...doc.lines];
  while (baseLines.length > 0 && baseLines[baseLines.length - 1]!.trim() === "") {
    baseLines.pop();
  }
  if (baseLines.length === 0) {
    return `${fencedLines.join("\n")}\n`;
  }
  return `${baseLines.join("\n")}\n\n${fencedLines.join("\n")}\n`;
}

export function upsertTopLevelProjectDocMaxBytes(
  content: string,
  maxBytes: number,
): string {
  const doc = parseTomlDocument(content);
  const lines = [...doc.lines];

  const existing = doc.assignments.find(
    (a) => a.section.length === 0 && a.key === "project_doc_max_bytes",
  );

  if (existing) {
    const line = lines[existing.lineIndex]!;
    const { code } = stripTomlCommentAndAdvance(line, null);
    const commentPart = line.slice(code.length);
    const indentMatch = code.match(/^(\s*)/);
    const indent = indentMatch ? indentMatch[1] : "";
    const trailingSpacesMatch = code.match(/(\s*)$/);
    const trailingBeforeComment = commentPart ? (trailingSpacesMatch?.[1] ?? " ") : "";
    lines[existing.lineIndex] =
      `${indent}project_doc_max_bytes = ${maxBytes}${trailingBeforeComment}${commentPart}`;
    return `${lines.join("\n")}\n`;
  }

  // Insert in top-level section: before first [table] or fence, or at end of file.
  let insertAt = lines.length;
  const firstTableLine = doc.tableHeaders[0]?.lineIndex;
  const fenceStartLine = doc.fence?.startLine;
  if (firstTableLine !== undefined) insertAt = Math.min(insertAt, firstTableLine);
  if (fenceStartLine !== undefined) insertAt = Math.min(insertAt, fenceStartLine);

  // Back up over blank lines right before the first table/fence so the new key sits
  // neatly with existing top-level keys.
  let targetIdx = insertAt;
  while (targetIdx > 0 && lines[targetIdx - 1]!.trim() === "") {
    targetIdx--;
  }

  lines.splice(targetIdx, 0, `project_doc_max_bytes = ${maxBytes}`);
  // Ensure there's a blank line separating top-level keys from the following table/fence.
  const nextLineIdx = targetIdx + 1;
  if (nextLineIdx < lines.length && lines[nextLineIdx]!.trim() !== "") {
    const isTableOrFence =
      nextLineIdx === (firstTableLine !== undefined ? firstTableLine + 1 : -1) ||
      nextLineIdx === (fenceStartLine !== undefined ? fenceStartLine + 1 : -1);
    if (isTableOrFence) {
      lines.splice(nextLineIdx, 0, "");
    }
  }

  return `${lines.join("\n")}\n`;
}

export function isLegacyCodexMcpFile(cwd: string): boolean {
  const abs = path.join(cwd, LEGACY_CODEX_MCP_PATH);
  if (!fs.existsSync(abs)) return false;
  try {
    const content = fs.readFileSync(abs, "utf8");
    return (
      LEGACY_STANDALONE_RE.test(content) ||
      content.includes("ai-context: do not edit; generated from .ai/mcp.json") ||
      FENCE_BEGIN_RE.test(content)
    );
  } catch {
    return false;
  }
}

export interface CodexMcpSecretCandidate {
  server: string;
  field: string;
  value: string;
  isUrl: boolean;
}

export function extractCodexMcpSecretCandidates(
  content: string,
): CodexMcpSecretCandidate[] {
  const doc = parseTomlDocument(content);
  const candidates: CodexMcpSecretCandidate[] = [];

  for (const assignment of doc.assignments) {
    if (assignment.section[0] !== "mcp_servers") continue;
    const server = assignment.section[1];
    if (!server) continue;

    // [mcp_servers.<name>.env] -> every literal string value
    if (assignment.section.length === 3 && assignment.section[2] === "env") {
      const value = decodeTomlString(assignment.rawValue);
      if (value !== null) {
        candidates.push({
          server,
          field: `env.${assignment.key}`,
          value,
          isUrl: false,
        });
      }
      continue;
    }

    // [mcp_servers.<name>.http_headers] -> every literal header value
    if (assignment.section.length === 3 && assignment.section[2] === "http_headers") {
      const value = decodeTomlString(assignment.rawValue);
      if (value !== null) {
        candidates.push({
          server,
          field: `http_headers.${assignment.key}`,
          value,
          isUrl: false,
        });
      }
      continue;
    }

    // [mcp_servers.<name>]
    if (assignment.section.length === 2) {
      if (assignment.key === "url") {
        const value = decodeTomlString(assignment.rawValue);
        if (value !== null) {
          candidates.push({ server, field: "url", value, isUrl: true });
        }
      } else if (assignment.key === "http_headers") {
        const table = parseTomlInlineTable(assignment.rawValue);
        if (table) {
          for (const [hdr, val] of Object.entries(table)) {
            candidates.push({
              server,
              field: `http_headers.${hdr}`,
              value: val,
              isUrl: false,
            });
          }
        }
      } else if (assignment.key === "env") {
        const table = parseTomlInlineTable(assignment.rawValue);
        if (table) {
          for (const [envKey, val] of Object.entries(table)) {
            candidates.push({
              server,
              field: `env.${envKey}`,
              value: val,
              isUrl: false,
            });
          }
        }
      }
    }
  }

  return candidates;
}

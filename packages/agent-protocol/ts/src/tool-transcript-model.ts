/**
 * Zero-dependency transcript parsing helpers shared by `@steerable/agent-shell-web`
 * and `@steerable/agent-cli` (TUI).
 *
 * Lives in Tier-1 `@steerable/agent-protocol` (alongside `turn-failure-kind.ts`)
 * so browser bundles and Node TUI share one implementation for:
 *   1. Unwrapping serialized / 300-char-truncated `ToolResult` JSON envelopes;
 *   2. Extracting clean terminal `command`, `stdout`, `stderr`, `exitCode`;
 *   3. Extracting or synthesizing Unified Diff + `+added / -removed` stats;
 *   4. Detecting skill invocations (`skill` tool or reading `.../SKILL.md`);
 *   5. Codex-style head + tail middle output truncation (`truncateOutputMiddle`).
 */

import {
  classifyShellCommand,
  extractSkillNameFromPath,
  type ClassifiedShellAction,
} from './shell-command-classifier.js';

const ENVELOPE_KEYS = new Set([
  'success',
  'error',
  'message',
  'data',
  'needsFollowup',
  'terminal',
  'nextAction',
]);

export interface ToolEnvelope {
  success: boolean | null;
  error: string | null;
  message: string | null;
  fields: Record<string, unknown>;
}

export interface TerminalExecutionView {
  settled: boolean;
  command: string | null;
  language: string | null;
  cwd: string | null;
  packages?: string[];
  stdout: string;
  stderr: string;
  error: string | null;
  exitCode: number | null;
  timedOut: boolean;
}

export interface FileChangePreview {
  path: string;
  isWrite: boolean;
  addedLines: number;
  removedLines: number;
  totalLines: number | null;
  diff: string | null;
  contentPreview: string | null;
  error?: string | null;
}

export interface TruncatedOutput {
  truncated: boolean;
  totalLines: number;
  head: string;
  tail: string;
  omittedLines: number;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(obj: Record<string, unknown> | null, key: string): string | null {
  if (!obj) return null;
  const value = obj[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Parse a JSON object/array string when well-formed; return original value otherwise. */
export function parseJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

export function extractPartialJsonStringFieldWithState(
  raw: string,
  field: string,
): { value: string; complete: boolean } | null {
  const pattern = new RegExp(`"${field}"\\s*:\\s*"`);
  const match = pattern.exec(raw);
  if (!match) return null;
  let idx = match.index + match[0].length;
  let out = '';
  while (idx < raw.length) {
    const ch = raw[idx];
    if (ch === '"') {
      return { value: out, complete: true };
    }
    if (ch === '\\') {
      if (idx + 1 >= raw.length) break;
      const next = raw[idx + 1];
      switch (next) {
        case '"':
        case '\\':
        case '/':
          out += next;
          idx += 2;
          break;
        case 'n':
          out += '\n';
          idx += 2;
          break;
        case 'r':
          out += '\r';
          idx += 2;
          break;
        case 't':
          out += '\t';
          idx += 2;
          break;
        case 'b':
          out += '\b';
          idx += 2;
          break;
        case 'f':
          out += '\f';
          idx += 2;
          break;
        case 'u': {
          const hex = raw.slice(idx + 2, idx + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(Number.parseInt(hex, 16));
            idx += 6;
          } else {
            out += 'u';
            idx += 2;
          }
          break;
        }
        default:
          out += next;
          idx += 2;
          break;
      }
      continue;
    }
    out += ch;
    idx += 1;
  }
  return { value: out, complete: false };
}

export function extractPartialJsonStringField(raw: string, field: string): string | null {
  return extractPartialJsonStringFieldWithState(raw, field)?.value ?? null;
}

export function extractPartialJsonExitCode(raw: string): number | null {
  const match = /"(?:exitCode|exit_code|returncode)"\s*:\s*(-?\d+)/.exec(raw);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) ? num : null;
}

function numericExitCode(record: Record<string, unknown> | null): number | null {
  if (!record) return null;
  for (const key of ['exitCode', 'exit_code', 'returncode']) {
    const val = record[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return null;
}

/** Unwrap a sidecar `ToolResult` (object or JSON/truncated-JSON string) into normalized envelope fields. */
export function parseToolEnvelope(result: unknown): ToolEnvelope {
  const parsed = parseJsonValue(result);
  const obj = asObject(parsed);
  if (!obj) {
    if (typeof parsed === 'string' && parsed.trimStart().startsWith('{')) {
      const successMatch = /"success"\s*:\s*(true|false)/.exec(parsed);
      const partialErr = extractPartialJsonStringField(parsed, 'error');
      const partialMsg = extractPartialJsonStringField(parsed, 'message');
      if (successMatch || partialErr || partialMsg) {
        return {
          success: successMatch ? successMatch[1] === 'true' : null,
          error: partialErr?.trim() || null,
          message: partialMsg?.trim() || null,
          fields: {},
        };
      }
    }
    return {
      success: null,
      error: null,
      message: typeof parsed === 'string' && parsed.trim() ? parsed.trim() : null,
      fields: {},
    };
  }
  const data = asObject(obj.data);
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!ENVELOPE_KEYS.has(key) && value !== undefined) fields[key] = value;
  }
  if (data) {
    for (const [key, value] of Object.entries(data)) {
      if (key === 'durationMs' || value === undefined) continue;
      fields[key] = value;
    }
  }
  const dataText = typeof obj.data === 'string' && obj.data.trim() ? obj.data.trim() : null;
  return {
    success: typeof obj.success === 'boolean' ? obj.success : null,
    error: stringField(obj, 'error'),
    message: stringField(obj, 'message') ?? stringField(data, 'message') ?? dataText,
    fields,
  };
}

function collectPackageList(argsObj: Record<string, unknown> | null): string[] | undefined {
  if (!argsObj) return undefined;
  const pkgs: string[] = [];
  for (const key of ['pipPackages', 'npmPackages']) {
    const arr = argsObj[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (typeof item === 'string' && item.trim()) pkgs.push(item.trim());
    }
  }
  return pkgs.length > 0 ? pkgs : undefined;
}

/** Unwrap a terminal/snippet tool call into clean command + stdout/stderr without internal `_sandbox` keys. */
export function parseTerminalExecution(action: {
  arguments?: unknown;
  result?: unknown;
}): TerminalExecutionView {
  const argsObj = asObject(action.arguments);
  const rawCommand =
    (typeof argsObj?.command === 'string' && argsObj.command.trim() ? argsObj.command : null) ??
    (typeof argsObj?.cmd === 'string' && argsObj.cmd.trim() ? argsObj.cmd : null) ??
    (typeof argsObj?.code === 'string' && argsObj.code.trim() ? argsObj.code : null) ??
    (typeof argsObj?.chars === 'string' && argsObj.chars.length > 0 ? argsObj.chars : null) ??
    stringField(argsObj, 'scriptId');
  const language = stringField(argsObj, 'language');
  const cwd = stringField(argsObj, 'cwd');
  const packages = collectPackageList(argsObj);
  const baseMeta = packages ? { packages } : {};

  if (action.result === undefined || action.result === null) {
    return {
      settled: false,
      command: rawCommand,
      language,
      cwd,
      ...baseMeta,
      stdout: '',
      stderr: '',
      error: null,
      exitCode: null,
      timedOut: false,
    };
  }

  const parsed = parseJsonValue(action.result);
  if (typeof parsed === 'string') {
    if (parsed.trimStart().startsWith('{')) {
      const stdout =
        extractPartialJsonStringField(parsed, 'stdout') ??
        extractPartialJsonStringField(parsed, 'output') ??
        extractPartialJsonStringField(parsed, 'message') ??
        '';
      const stderr = extractPartialJsonStringField(parsed, 'stderr') ?? '';
      const rawErr = extractPartialJsonStringField(parsed, 'error');
      const exitCode = extractPartialJsonExitCode(parsed);
      const timedOut = /"timedOut"\s*:\s*true/.test(parsed);
      if (stdout || stderr || rawErr || exitCode !== null || /"_sandbox"|"success"/.test(parsed)) {
        const dedupedError =
          rawErr && rawErr.trim() !== stderr.trim() && rawErr.trim() !== stdout.trim()
            ? rawErr.trim()
            : null;
        return {
          settled: true,
          command: rawCommand,
          language,
          cwd,
          ...baseMeta,
          stdout,
          stderr,
          error: dedupedError,
          exitCode,
          timedOut,
        };
      }
    }
    return {
      settled: true,
      command: rawCommand,
      language,
      cwd,
      ...baseMeta,
      stdout: parsed,
      stderr: '',
      error: null,
      exitCode: null,
      timedOut: false,
    };
  }

  const obj = asObject(parsed);
  if (!obj) {
    return {
      settled: true,
      command: rawCommand,
      language,
      cwd,
      ...baseMeta,
      stdout: String(parsed),
      stderr: '',
      error: null,
      exitCode: null,
      timedOut: false,
    };
  }

  const dataObj = asObject(obj.data);
  const exitCode = numericExitCode(dataObj) ?? numericExitCode(obj);
  const stdout =
    (typeof dataObj?.stdout === 'string' ? dataObj.stdout : null) ??
    (typeof dataObj?.output === 'string' ? dataObj.output : null) ??
    (typeof obj.data === 'string' ? obj.data : null) ??
    (typeof obj.stdout === 'string' ? obj.stdout : null) ??
    (typeof obj.output === 'string' ? obj.output : null) ??
    (obj.success !== false && typeof obj.message === 'string' ? obj.message : null) ??
    '';
  const stderr =
    (typeof dataObj?.stderr === 'string' ? dataObj.stderr : null) ??
    (typeof obj.stderr === 'string' ? obj.stderr : null) ??
    '';
  const rawError =
    (obj.success === false && stringField(dataObj, 'message')
      ? stringField(dataObj, 'message')
      : null) ??
    stringField(obj, 'error') ??
    stringField(dataObj, 'error');
  const dedupedError =
    rawError && rawError !== stderr.trim() && rawError !== stdout.trim() ? rawError : null;
  const timedOut = dataObj?.timedOut === true || obj.timedOut === true;

  return {
    settled: true,
    command: rawCommand,
    language,
    cwd,
    ...baseMeta,
    stdout,
    stderr,
    error: dedupedError,
    exitCode,
    timedOut,
  };
}

/** True when a classified search command (`rg`/`grep`) exited with code 1 and empty stderr (standard "no matches"). */
export function isBenignSearchNoMatch(
  classified: ClassifiedShellAction | null,
  terminal: TerminalExecutionView,
): boolean {
  if (!classified || classified.kind !== 'search') return false;
  if (!terminal.settled || terminal.exitCode !== 1) return false;
  if (terminal.stderr.trim().length > 0) return false;
  if (terminal.error && !/exit(?:ed with)? code 1\b/i.test(terminal.error)) return false;
  return true;
}

/** Detect `skill` tool calls or `SKILL.md` file/shell reads. */
export function extractSkillInvocation(action: {
  tool: string;
  arguments?: unknown;
}): { skillName: string; path: string | null } | null {
  const args = asObject(action.arguments);
  if (action.tool === 'skill' || action.tool === 'load_skill' || action.tool === 'use_skill') {
    const name =
      stringField(args, 'name') ??
      stringField(args, 'skill') ??
      stringField(args, 'skillName') ??
      stringField(args, 'id');
    if (name) return { skillName: name, path: stringField(args, 'path') };
  }
  if (action.tool === 'local_read_file' || action.tool === 'read_file') {
    const rawPath = stringField(args, 'path') ?? stringField(args, 'file') ?? stringField(args, 'target');
    if (rawPath) {
      const skillName = extractSkillNameFromPath(rawPath);
      if (skillName) return { skillName, path: rawPath };
    }
  }
  if (action.tool === 'local_exec_shell' || action.tool === 'bash' || action.tool === 'pwsh') {
    const rawCmd = stringField(args, 'command') ?? stringField(args, 'cmd');
    if (rawCmd) {
      const classified = classifyShellCommand(rawCmd);
      if (classified.kind === 'skill') {
        return { skillName: classified.skillName, path: classified.path };
      }
    }
  }
  return null;
}

function countDiffLines(diff: string): { addedLines: number; removedLines: number } {
  let addedLines = 0;
  let removedLines = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+') && !line.startsWith('+++')) addedLines += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) removedLines += 1;
  }
  return { addedLines, removedLines };
}

interface RawEditBlock {
  oldText: string;
  newText: string;
}

function pickEditString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    if (typeof record[key] === 'string') return record[key];
  }
  return null;
}

const OLD_EDIT_KEYS = ['oldText', 'old_text', 'old_string'] as const;
const NEW_EDIT_KEYS = ['newText', 'new_text', 'new_string'] as const;

function collectRawEdits(args: Record<string, unknown> | null): RawEditBlock[] {
  if (!args) return [];
  const out: RawEditBlock[] = [];
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      const row = asObject(item);
      if (!row) continue;
      const oldText = pickEditString(row, OLD_EDIT_KEYS);
      const newText = pickEditString(row, NEW_EDIT_KEYS);
      if (oldText !== null && newText !== null) {
        out.push({ oldText, newText });
      }
    }
  }
  if (out.length === 0) {
    const oldText = pickEditString(args, OLD_EDIT_KEYS);
    const newText = pickEditString(args, NEW_EDIT_KEYS);
    if (oldText !== null && newText !== null) {
      out.push({ oldText, newText });
    }
  }
  return out;
}

function splitLogicalLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized.length === 0) return [];
  const lines = normalized.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function synthesizeDiffFromEdits(
  path: string,
  edits: readonly RawEditBlock[],
): { diff: string; addedLines: number; removedLines: number } | null {
  if (edits.length === 0) return null;
  const hunks: string[] = [`--- a/${path}`, `+++ b/${path}`];
  let addedLines = 0;
  let removedLines = 0;

  for (const edit of edits) {
    const oldLines = splitLogicalLines(edit.oldText);
    const newLines = splitLogicalLines(edit.newText);

    let prefix = 0;
    while (
      prefix < oldLines.length &&
      prefix < newLines.length &&
      oldLines[prefix] === newLines[prefix]
    ) {
      prefix += 1;
    }

    let suffix = 0;
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }

    const removedSlice = oldLines.slice(prefix, oldLines.length - suffix);
    const addedSlice = newLines.slice(prefix, newLines.length - suffix);
    const contextBefore = oldLines.slice(Math.max(0, prefix - 2), prefix);
    const contextAfter = oldLines.slice(
      oldLines.length - suffix,
      Math.min(oldLines.length, oldLines.length - suffix + 2),
    );

    const oldCount = contextBefore.length + removedSlice.length + contextAfter.length;
    const newCount = contextBefore.length + addedSlice.length + contextAfter.length;
    hunks.push(`@@ -1,${oldCount} +1,${newCount} @@`);
    for (const line of contextBefore) hunks.push(` ${line}`);
    for (const line of removedSlice) {
      hunks.push(`-${line}`);
      removedLines += 1;
    }
    for (const line of addedSlice) {
      hunks.push(`+${line}`);
      addedLines += 1;
    }
    for (const line of contextAfter) hunks.push(` ${line}`);
  }

  return { diff: hunks.join('\n'), addedLines, removedLines };
}

function extractResultDiff(result: unknown): { diff: string; complete: boolean } | null {
  const parsed = parseJsonValue(result);
  const obj = asObject(parsed);
  if (obj) {
    const data = asObject(obj.data);
    const rawDiff =
      (typeof data?.diff === 'string' && data.diff.length > 0 ? data.diff : null) ??
      (typeof obj.diff === 'string' && obj.diff.length > 0 ? obj.diff : null);
    if (rawDiff) {
      return { diff: rawDiff.replace(/\u2026$/, ''), complete: !rawDiff.endsWith('…') };
    }
    return null;
  }
  if (typeof parsed === 'string' && parsed.trimStart().startsWith('{')) {
    const partial = extractPartialJsonStringFieldWithState(parsed, 'diff');
    if (partial && partial.value.length > 0) {
      const cleaned = partial.value.replace(/\u2026$/, '');
      return {
        diff: cleaned,
        complete: partial.complete && !partial.value.endsWith('…'),
      };
    }
  }
  return null;
}

const FILE_CHANGE_TOOLS = new Set([
  'local_edit_file',
  'edit_file',
  'apply_patch',
  'local_write_file',
  'write_file',
]);

/**
 * Extract unified diff + `+added / -removed` counts for file mutation tools.
 * Recovers full unified diffs from `arguments.edits` when persisted `result`
 * strings were truncated to 300 characters.
 */
export function extractFileChangePreview(action: {
  tool: string;
  arguments?: unknown;
  result?: unknown;
}): FileChangePreview | null {
  const args = asObject(action.arguments);
  const resultDiff = extractResultDiff(action.result);
  if (!FILE_CHANGE_TOOLS.has(action.tool) && !resultDiff) return null;

  const isWrite = action.tool === 'local_write_file' || action.tool === 'write_file';
  const invalidMeta = asObject(args?._steerable_invalid_arguments);
  const rawPatch =
    stringField(args, 'patch') ??
    stringField(args, 'diff') ??
    (typeof action.arguments === 'string' ? action.arguments : null);
  const patchHeaderPath = rawPatch
    ? /^\+\+\+\s+(?:b\/)?([^\r\n]+)/m.exec(rawPatch)?.[1]?.trim() ??
      /^\*\*\* (?:Update|Add|Delete) File:\s*([^\r\n]+)/m.exec(rawPatch)?.[1]?.trim() ??
      null
    : null;
  const path =
    stringField(args, 'path') ??
    stringField(args, 'file') ??
    stringField(args, 'target') ??
    stringField(invalidMeta, 'targetHint') ??
    patchHeaderPath ??
    'file';
  const envelope =
    action.result !== undefined && action.result !== null
      ? parseToolEnvelope(action.result)
      : null;
  const failureError =
    envelope && (envelope.success === false || Boolean(envelope.error))
      ? envelope.message && envelope.error && !envelope.message.startsWith(envelope.error)
        ? `${envelope.error}: ${envelope.message}`
        : (envelope.message ?? envelope.error)
      : null;
  const errorMeta = failureError ? { error: failureError } : {};

  if (resultDiff && resultDiff.complete) {
    const { addedLines, removedLines } = countDiffLines(resultDiff.diff);
    return {
      path,
      isWrite,
      addedLines,
      removedLines,
      totalLines: null,
      diff: resultDiff.diff,
      contentPreview: null,
      ...errorMeta,
    };
  }

  const edits = collectRawEdits(args);
  const synthesized = synthesizeDiffFromEdits(path, edits);
  if (synthesized) {
    return {
      path,
      isWrite,
      addedLines: synthesized.addedLines,
      removedLines: synthesized.removedLines,
      totalLines: null,
      diff: synthesized.diff,
      contentPreview: null,
      ...errorMeta,
    };
  }

  if (rawPatch && (action.tool === 'apply_patch' || rawPatch.includes('@@') || rawPatch.includes('*** '))) {
    const { addedLines, removedLines } = countDiffLines(rawPatch);
    return {
      path,
      isWrite,
      addedLines,
      removedLines,
      totalLines: null,
      diff: rawPatch,
      contentPreview: null,
      ...errorMeta,
    };
  }

  if (isWrite) {
    const content = typeof args?.content === 'string' ? args.content : null;
    const lines = content !== null ? splitLogicalLines(content) : null;
    return {
      path,
      isWrite: true,
      addedLines: lines ? lines.length : 0,
      removedLines: 0,
      totalLines: lines ? lines.length : null,
      diff: resultDiff?.diff ?? null,
      contentPreview: content,
      ...errorMeta,
    };
  }

  if (resultDiff) {
    const { addedLines, removedLines } = countDiffLines(resultDiff.diff);
    return {
      path,
      isWrite,
      addedLines,
      removedLines,
      totalLines: null,
      diff: resultDiff.diff,
      contentPreview: null,
      ...errorMeta,
    };
  }

  if (FILE_CHANGE_TOOLS.has(action.tool) && (path !== 'file' || failureError !== null)) {
    return {
      path,
      isWrite,
      addedLines: 0,
      removedLines: 0,
      totalLines: null,
      diff: null,
      contentPreview: null,
      ...errorMeta,
    };
  }

  return null;
}

/**
 * Keep head + tail lines of multi-line command output so both the command header
 * and trailing error/summary stay visible on screen without scrolling.
 */
export function truncateOutputMiddle(
  text: string,
  options?: {
    headLines?: number;
    tailLines?: number;
    minTotalLines?: number;
  },
): TruncatedOutput {
  const headLines = options?.headLines ?? 5;
  const tailLines = options?.tailLines ?? 5;
  const minTotalLines = options?.minTotalLines ?? 12;

  const normalized = text.replace(/\r\n/g, '\n').replace(/\n$/, '');
  if (!normalized) {
    return { truncated: false, totalLines: 0, head: '', tail: '', omittedLines: 0 };
  }
  const lines = normalized.split('\n');
  if (lines.length < minTotalLines || lines.length <= headLines + tailLines) {
    return {
      truncated: false,
      totalLines: lines.length,
      head: normalized,
      tail: '',
      omittedLines: 0,
    };
  }
  return {
    truncated: true,
    totalLines: lines.length,
    head: lines.slice(0, headLines).join('\n'),
    tail: lines.slice(-tailLines).join('\n'),
    omittedLines: lines.length - headLines - tailLines,
  };
}

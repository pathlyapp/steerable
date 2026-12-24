import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalPathInside } from '../fence-path.js';
import { getUserDataDir } from '../runtime.js';
import {
  HOOK_EVENT_NAMES,
  type CommandHookAction,
  type HookAction,
  type HookEventName,
  type HooksConfigDocument,
  type HooksMap,
  type McpHookAction,
  type ProjectHooksInspection,
} from './types.js';

export const DEFAULT_HOOK_TIMEOUT_MS = 15_000;
export const MIN_HOOK_TIMEOUT_MS = 500;
export const MAX_HOOK_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_CONSECUTIVE_HOOK_BLOCKS = 5;
export const MAX_ALLOWED_CONSECUTIVE_HOOK_BLOCKS = 10;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function clampHookTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_HOOK_TIMEOUT_MS;
  return Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(MIN_HOOK_TIMEOUT_MS, Math.floor(raw)));
}

export function clampMaxConsecutiveBlocks(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MAX_CONSECUTIVE_HOOK_BLOCKS;
  return Math.min(MAX_ALLOWED_CONSECUTIVE_HOOK_BLOCKS, Math.max(1, Math.floor(raw)));
}

function normalizeSingleAction(raw: unknown): HookAction | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const matcher = typeof rec.matcher === 'string' && rec.matcher.trim() ? rec.matcher.trim() : undefined;
  const enabled = rec.enabled === undefined ? true : Boolean(rec.enabled);
  const timeoutMs = rec.timeoutMs !== undefined ? clampHookTimeoutMs(rec.timeoutMs) : undefined;
  const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined;

  const explicitType = typeof rec.type === 'string' ? rec.type.trim().toLowerCase() : '';
  if (explicitType === 'mcp' || (!explicitType && typeof rec.tool === 'string' && !rec.command)) {
    const tool = typeof rec.tool === 'string' ? rec.tool.trim() : '';
    if (!tool) return null;
    const server = typeof rec.server === 'string' && rec.server.trim() ? rec.server.trim() : undefined;
    const argsRec = asRecord(rec.arguments);
    const out: McpHookAction = {
      ...(id ? { id } : {}),
      type: 'mcp',
      ...(server ? { server } : {}),
      tool,
      ...(matcher ? { matcher } : {}),
      ...(argsRec ? { arguments: { ...argsRec } } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      enabled,
    };
    return out;
  }

  const command = typeof rec.command === 'string' ? rec.command.trim() : '';
  if (!command) return null;
  const out: CommandHookAction = {
    ...(id ? { id } : {}),
    type: 'command',
    command,
    ...(matcher ? { matcher } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    enabled,
  };
  return out;
}

/**
 * Normalizes both flat `{ hooks: { PreToolUse: [{ type: 'command', command, matcher }] } }`
 * and nested Claude-style `{ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command }] }] } }`
 * into our canonical `HooksConfigDocument`.
 */
export function normalizeHooksConfig(raw: unknown): HooksConfigDocument {
  const root = asRecord(raw) ?? {};
  const hooksContainer = asRecord(root.hooks) ?? root;
  const hooks: HooksMap = {};

  for (const eventName of HOOK_EVENT_NAMES) {
    const entries = hooksContainer[eventName];
    if (!Array.isArray(entries)) continue;
    const normalized: HookAction[] = [];
    for (const item of entries) {
      const itemRec = asRecord(item);
      if (itemRec && Array.isArray(itemRec.hooks)) {
        const groupMatcher =
          typeof itemRec.matcher === 'string' && itemRec.matcher.trim()
            ? itemRec.matcher.trim()
            : undefined;
        for (const inner of itemRec.hooks) {
          const innerRec = asRecord(inner);
          if (!innerRec) continue;
          const merged =
            groupMatcher && innerRec.matcher === undefined
              ? { ...innerRec, matcher: groupMatcher }
              : innerRec;
          const action = normalizeSingleAction(merged);
          if (action) normalized.push(action);
        }
        continue;
      }
      const action = normalizeSingleAction(item);
      if (action) normalized.push(action);
    }
    if (normalized.length > 0) {
      hooks[eventName] = normalized;
    }
  }

  return {
    version: 1,
    ...(root.maxConsecutiveBlocks !== undefined
      ? { maxConsecutiveBlocks: clampMaxConsecutiveBlocks(root.maxConsecutiveBlocks) }
      : {}),
    hooks,
  };
}

export function countHooks(doc: HooksConfigDocument): number {
  let total = 0;
  for (const eventName of HOOK_EVENT_NAMES) {
    total += doc.hooks[eventName]?.length ?? 0;
  }
  return total;
}

export function userHooksFilePath(userDataDir = getUserDataDir()): string {
  return path.join(userDataDir, 'hooks.json');
}

export function sharedSteerableHooksFilePath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.steerable', 'hooks.json');
}

export function projectHooksFilePath(projectFolderPath: string): string {
  return path.join(projectFolderPath, '.steerable', 'hooks.json');
}

function readHooksFileIfPresent(filePath: string): {
  exists: boolean;
  doc: HooksConfigDocument;
  error?: string;
} {
  if (!fs.existsSync(filePath)) {
    return { exists: false, doc: { version: 1, hooks: {} } };
  }
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) {
      return { exists: false, doc: { version: 1, hooks: {} } };
    }
    const rawText = fs.readFileSync(filePath, 'utf8');
    if (!rawText.trim()) {
      return { exists: true, doc: { version: 1, hooks: {} } };
    }
    const parsed = JSON.parse(rawText) as unknown;
    return { exists: true, doc: normalizeHooksConfig(parsed) };
  } catch (err) {
    return {
      exists: true,
      doc: { version: 1, hooks: {} },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function readUserHooksConfig(options?: {
  userDataDir?: string;
  homeDir?: string;
  includeSharedHome?: boolean;
}): {
  primaryPath: string;
  doc: HooksConfigDocument;
  error?: string;
} {
  const userDataDir = options?.userDataDir ?? getUserDataDir();
  const primaryPath = userHooksFilePath(userDataDir);
  const primary = readHooksFileIfPresent(primaryPath);
  if (options?.includeSharedHome === false) {
    return { primaryPath, doc: primary.doc, ...(primary.error ? { error: primary.error } : {}) };
  }

  const sharedPath = sharedSteerableHooksFilePath(options?.homeDir);
  if (path.resolve(sharedPath) === path.resolve(primaryPath)) {
    return { primaryPath, doc: primary.doc, ...(primary.error ? { error: primary.error } : {}) };
  }
  const shared = readHooksFileIfPresent(sharedPath);
  return {
    primaryPath,
    doc: mergeHooksDocuments(shared.doc, primary.doc),
    ...(primary.error ? { error: primary.error } : shared.error ? { error: shared.error } : {}),
  };
}

export function writeUserHooksConfig(
  input: unknown,
  userDataDir = getUserDataDir(),
): HooksConfigDocument {
  const doc = normalizeHooksConfig(input);
  for (const eventName of HOOK_EVENT_NAMES) {
    const list = doc.hooks[eventName];
    if (!list) continue;
    doc.hooks[eventName] = list.map((item) => ({
      ...item,
      id: item.id || randomUUID(),
    }));
  }
  const target = userHooksFilePath(userDataDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, target);
  return doc;
}

/**
 * Inspects and optionally loads `<projectFolder>/.steerable/hooks.json`.
 *
 * Security invariant: untrusted projects NEVER have their project hooks parsed
 * into active execution; we only report `skippedUntrusted: true` when the file exists.
 * Symlinks escaping `projectFolder` are rejected fail-closed.
 */
export function loadProjectHooksConfig(
  projectFolderPath: string | null | undefined,
  trusted: boolean,
): {
  inspection: ProjectHooksInspection | null;
  doc: HooksConfigDocument;
} {
  if (!projectFolderPath || !projectFolderPath.trim()) {
    return { inspection: null, doc: { version: 1, hooks: {} } };
  }
  const hookPath = projectHooksFilePath(projectFolderPath);
  let exists = false;
  try {
    const st = fs.lstatSync(hookPath);
    exists = st.isFile() || st.isSymbolicLink();
  } catch {
    exists = false;
  }

  if (!exists) {
    return {
      inspection: {
        path: hookPath,
        exists: false,
        trusted,
        loaded: false,
        skippedUntrusted: false,
        hookCount: 0,
      },
      doc: { version: 1, hooks: {} },
    };
  }

  if (!trusted) {
    return {
      inspection: {
        path: hookPath,
        exists: true,
        trusted: false,
        loaded: false,
        skippedUntrusted: true,
        hookCount: 0,
      },
      doc: { version: 1, hooks: {} },
    };
  }

  if (!canonicalPathInside(projectFolderPath, hookPath)) {
    return {
      inspection: {
        path: hookPath,
        exists: true,
        trusted: true,
        loaded: false,
        skippedUntrusted: false,
        hookCount: 0,
        error: 'Project hooks.json resolves outside the project folder',
      },
      doc: { version: 1, hooks: {} },
    };
  }

  const parsed = readHooksFileIfPresent(hookPath);
  return {
    inspection: {
      path: hookPath,
      exists: true,
      trusted: true,
      loaded: !parsed.error,
      skippedUntrusted: false,
      hookCount: countHooks(parsed.doc),
      ...(parsed.error ? { error: parsed.error } : {}),
    },
    doc: parsed.doc,
  };
}

export function mergeHooksDocuments(
  ...docs: readonly HooksConfigDocument[]
): HooksConfigDocument {
  const merged: HooksMap = {};
  let maxConsecutiveBlocks: number | undefined;

  for (const doc of docs) {
    if (doc.maxConsecutiveBlocks !== undefined) {
      maxConsecutiveBlocks =
        maxConsecutiveBlocks === undefined
          ? doc.maxConsecutiveBlocks
          : Math.min(maxConsecutiveBlocks, doc.maxConsecutiveBlocks);
    }
    for (const eventName of HOOK_EVENT_NAMES) {
      const list = doc.hooks[eventName];
      if (!list || list.length === 0) continue;
      merged[eventName] = [...(merged[eventName] ?? []), ...list];
    }
  }

  return {
    version: 1,
    ...(maxConsecutiveBlocks !== undefined ? { maxConsecutiveBlocks } : {}),
    hooks: merged,
  };
}

/**
 * Linear-time tool name matcher (zero dynamic RegExp compilation to eliminate ReDoS).
 * Supports `*`, pipe- or comma-separated patterns (`local_write_file|local_edit_file`),
 * prefix wildcards (`mcp__github__*`), and suffix wildcards (`*__create_issue`).
 */
export function hookMatcherMatchesTool(matcher: string | undefined, toolName: string): boolean {
  if (!matcher) return true;
  const trimmed = matcher.trim();
  if (!trimmed || trimmed === '*') return true;
  if (!toolName) return false;

  const target = toolName.trim();
  const segments = trimmed.split(/[|,]/);
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    if (seg === '*') return true;
    const startsWild = seg.startsWith('*');
    const endsWild = seg.endsWith('*');
    if (startsWild && endsWild && seg.length > 2) {
      const needle = seg.slice(1, -1);
      if (target.includes(needle)) return true;
    } else if (endsWild && !startsWild) {
      const prefix = seg.slice(0, -1);
      if (target.startsWith(prefix)) return true;
    } else if (startsWild && !endsWild) {
      const suffix = seg.slice(1);
      if (target.endsWith(suffix)) return true;
    } else if (target === seg) {
      return true;
    }
  }
  return false;
}

export function activeHooksForEvent(
  doc: HooksConfigDocument,
  event: HookEventName,
  toolName?: string,
): HookAction[] {
  const list = doc.hooks[event] ?? [];
  return list.filter((action) => {
    if (action.enabled === false) return false;
    if (event === 'PreToolUse' || event === 'PostToolUse') {
      return hookMatcherMatchesTool(action.matcher, toolName ?? '');
    }
    return true;
  });
}

/**
 * Per-chat dynamic directory grants for the current session.
 *
 * Powers both ``request_permissions`` and the out-of-workspace approval card's
 * "Allow this folder in this chat" action, immediately notifying any active
 * Sidecar turn via ``chat.grant_roots`` so subsequent tool calls in the SAME
 * turn can read/write inside the granted directory without re-prompting.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canonicalFencePath, canonicalPathInside } from '../fence-path.js';
import { getSidecarSupervisor } from '../sidecar/handle.js';
import { log } from '../log.js';

const chatDirectoryGrants = new Map<string, string[]>();

const SENSITIVE_HOME_SUBDIRS = ['.ssh', '.aws', '.gnupg', '.kube'];

/**
 * Normalize and validate whether a directory is safe to offer or accept as a
 * session-scoped directory grant (rejects `/`, `$HOME` itself, and credential dirs).
 */
export function normalizeGrantableDirectory(
  rawDir: string,
  homeDir = os.homedir(),
): string | null {
  if (typeof rawDir !== 'string' || !rawDir.trim()) return null;
  const trimmed = rawDir.trim();
  const expanded = trimmed.startsWith('~')
    ? path.join(homeDir, trimmed.slice(1))
    : trimmed;
  if (!path.isAbsolute(expanded)) return null;

  const resolved = canonicalFencePath(path.resolve(expanded));
  const parsedRoot = canonicalFencePath(path.parse(resolved).root);
  if (resolved === parsedRoot) return null;

  const canonicalHome = canonicalFencePath(path.resolve(homeDir));
  if (resolved === canonicalHome) return null;

  for (const sub of SENSITIVE_HOME_SUBDIRS) {
    const sensitivePath = canonicalFencePath(path.join(canonicalHome, sub));
    if (canonicalPathInside(sensitivePath, resolved)) {
      return null;
    }
  }
  return resolved;
}

/**
 * List directories dynamically granted for ``chatId`` in the current process.
 */
export function listChatGrantedDirectories(chatId: string): string[] {
  if (!chatId) return [];
  return [...(chatDirectoryGrants.get(chatId) ?? [])];
}

/**
 * Record one or more directory grants for ``chatId`` and push them to any
 * running Sidecar turn via ``chat.grant_roots``.
 */
export async function grantChatDirectories(
  chatId: string,
  directories: readonly string[],
  options?: { syncSidecar?: boolean; homeDir?: string },
): Promise<string[]> {
  if (!chatId) return [];
  const homeDir = options?.homeDir ?? os.homedir();
  const current = [...(chatDirectoryGrants.get(chatId) ?? [])];
  const added: string[] = [];

  for (const raw of directories) {
    const normalized = normalizeGrantableDirectory(raw, homeDir);
    if (!normalized) continue;
    try {
      fs.mkdirSync(normalized, { recursive: true });
    } catch {
      // Directory may already exist or be read-only; keep normalized path if stat-able.
    }
    if (!current.some((existing) => canonicalPathInside(existing, normalized))) {
      current.push(normalized);
      added.push(normalized);
    }
  }

  chatDirectoryGrants.set(chatId, current);

  if (added.length > 0 && options?.syncSidecar !== false) {
    const supervisor = getSidecarSupervisor();
    if (supervisor) {
      try {
        await supervisor.call('chat.grant_roots', {
          chatId,
          roots: current,
        });
      } catch (err) {
        log.warn('[approval] chat.grant_roots sync failed', err);
      }
    }
  }

  return current;
}

/**
 * Clear in-memory session directory grants (for isolated test teardown).
 */
export function clearChatGrantedDirectoriesForTests(chatId?: string): void {
  if (chatId) {
    chatDirectoryGrants.delete(chatId);
  } else {
    chatDirectoryGrants.clear();
  }
}

const FILE_PATH_ARG_TOOLS = new Set([
  'local_read_file',
  'local_write_file',
  'local_edit_file',
  'view_image',
]);

/**
 * Extract a concrete out-of-workspace directory that an approval card can offer
 * as "Allow this folder in this chat" (`suggestedDirectoryGrant`).
 */
export function extractSuggestedDirectoryGrant(input: {
  toolName: string;
  arguments: Record<string, unknown>;
  workspaceRoot: string | null;
  writableRoots: readonly string[];
  homeDir?: string;
}): string | undefined {
  const homeDir = input.homeDir ?? os.homedir();
  const baseRoot = input.workspaceRoot ? path.resolve(input.workspaceRoot) : null;

  let candidateTarget: string | null = null;
  let isDirectoryTarget = false;

  if (FILE_PATH_ARG_TOOLS.has(input.toolName)) {
    const rawPath = input.arguments.path;
    if (typeof rawPath === 'string' && rawPath.trim()) {
      candidateTarget = rawPath.trim();
    }
  } else if (input.toolName === 'present_files') {
    const files = input.arguments.files;
    if (Array.isArray(files) && files.length > 0) {
      const first = files[0];
      if (first && typeof first === 'object' && typeof (first as { path?: unknown }).path === 'string') {
        candidateTarget = ((first as { path: string }).path).trim();
      }
    }
  } else if (
    input.toolName === 'local_exec_shell'
    || input.toolName === 'pwsh'
    || input.toolName === 'local_run_snippet'
  ) {
    const rawCwd = input.arguments.cwd;
    if (typeof rawCwd === 'string' && rawCwd.trim()) {
      candidateTarget = rawCwd.trim();
      isDirectoryTarget = true;
    }
  }

  if (!candidateTarget) return undefined;

  const expanded = candidateTarget.startsWith('~')
    ? path.join(homeDir, candidateTarget.slice(1))
    : candidateTarget;
  const resolvedTarget = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : baseRoot
      ? path.resolve(baseRoot, expanded)
      : null;
  if (!resolvedTarget) return undefined;

  const canonicalTarget = canonicalFencePath(resolvedTarget);
  const effectiveRoots = [
    ...(baseRoot ? [baseRoot] : []),
    ...input.writableRoots,
  ];
  if (effectiveRoots.some((root) => canonicalPathInside(root, canonicalTarget))) {
    return undefined;
  }

  let targetDir = canonicalTarget;
  if (!isDirectoryTarget) {
    try {
      const st = fs.statSync(canonicalTarget);
      if (!st.isDirectory()) {
        targetDir = path.dirname(canonicalTarget);
      }
    } catch {
      targetDir = path.dirname(canonicalTarget);
    }
  }

  return normalizeGrantableDirectory(targetDir, homeDir) ?? undefined;
}

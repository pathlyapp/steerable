import path from 'node:path';
import { getLocale, tFor } from '../i18n.js';
import type { TurnFailureInfo } from './coreloop-stream.js';
import type { ChatAgentRecord } from '../storage/index.js';
import type { AgentCapability } from './agent-capability.js';
import { canonicalPathInside } from '../fence-path.js';
import { expandUserPath } from '../project-home.js';
import type { PackBackendBinaryResponse } from './pack-backend-routes.js';
import type { OriginChannel, Principal } from '../auth/index.js';

export interface LocalBackendRequest {
  method: string;
  path: string;
  body?: unknown;
  /** Raw HTTP request headers forwarded in HTTP mode. */
  headers?: Record<string, string | string[] | undefined>;
  /** Authenticated identity supplied by the HTTP layer. */
  principal?: Principal;
  /** Originating channel ('desktop' | 'web' | 'cli' | 'im' | 'webhook'). */
  originChannel?: OriginChannel;
}

export interface LocalBackendResponse<T = unknown> {
  status: number;
  data: T;
}

export type LocalBackendRawResponse<T = unknown> =
  | LocalBackendResponse<T>
  | PackBackendBinaryResponse;

/** Callback invoked immediately for each SSE chunk emitted during streaming. */
export type StreamEmit = (sseChunk: string) => void;

export interface StreamResult {
  status: number;
  /** Internal turn outcome used by automatic goal continuation. */
  turn?: {
    completionStatus: string;
    madeProgress: boolean;
    assistantText?: string;
    workspaceRoot?: string;
  };
}

export type ChatWakeTrigger = 'goal' | 'loop' | 'schedule' | 'hook_stop';

export interface WakeResult {
  started: boolean;
  reason?: 'busy' | 'failed';
  status?: number;
}

export interface StreamOptions {
  /** Cancellation signal from renderer stop, window teardown, or host exit. */
  signal?: AbortSignal;
}

/** Out-of-band event broadcast callback for async background updates. */
export type LocalBackendBroadcast = (eventName: string, payload: unknown) => void;

/** Effective agent configuration resolved once per turn. */
export interface TurnAgents {
  /** Parent agent bound to the session or selected on the turn payload. */
  parent: ChatAgentRecord | null;
  /** Mentioned agents deduplicated in mention order. */
  delegates: ChatAgentRecord[];
  /** Parent agent list carrying a non-empty rolePrompt for persona preamble. */
  personaAgents: ChatAgentRecord[];
  /** Display name of the parent agent, or null when falling back to brand identity. */
  identityName: string | null;
  /** Skill and tool capability policy of the parent agent. */
  capability: AgentCapability;
}

export interface ResolvedChatProject {
  name: string;
  folderPath: string;
  sourceFolders: string[];
}

export function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      String(item),
    ]),
  );
}

export function parseSourceFolders(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map(expandUserPath);
}

/** Parses a drag-and-drop project id list, returning null when invalid. */
export function readProjectOrderIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') return null;
    ids.push(item.trim());
  }
  return ids;
}

/** Size ceiling for JSON base64 artifact downloads over localBackend. */
export const MAX_LOCAL_DOWNLOAD_BYTES = 128 * 1024 * 1024;

/** Checks whether target resolves inside root (including root itself). */
export function isPathInsideRoot(root: string, target: string): boolean {
  return canonicalPathInside(root, target);
}

/** Extracts absolute turn-file paths from persisted messageMetadata JSON. */
export function turnFilePathsFromMetadata(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const files = (parsed as { turnFiles?: unknown }).turnFiles;
  if (!Array.isArray(files)) return [];
  const paths: string[] = [];
  for (const item of files) {
    if (!item || typeof item !== 'object') continue;
    const filePath = (item as { path?: unknown }).path;
    if (typeof filePath === 'string' && filePath) paths.push(filePath);
  }
  return paths;
}

const IMAGE_OR_ARTIFACT_ACTION_TOOLS = new Set([
  'view_image',
  'capture_display',
  'present_files',
  'local_write_file',
  'write_file',
  'local_edit_file',
  'edit_file',
]);

export function extractActionReferencedPaths(actions: unknown): string[] {
  if (!Array.isArray(actions)) return [];
  const paths: string[] = [];
  for (const raw of actions) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as {
      tool?: unknown;
      arguments?: unknown;
      result?: unknown;
      success?: unknown;
    };
    if (typeof row.tool !== 'string' || !IMAGE_OR_ARTIFACT_ACTION_TOOLS.has(row.tool)) continue;
    if (row.success === false) continue;

    if (row.arguments && typeof row.arguments === 'object') {
      const args = row.arguments as Record<string, unknown>;
      if (typeof args.path === 'string' && args.path.trim()) paths.push(args.path.trim());
      if (typeof args.file === 'string' && args.file.trim()) paths.push(args.file.trim());
    }

    let resultObj: Record<string, unknown> | null = null;
    if (typeof row.result === 'string' && row.result.trimStart().startsWith('{')) {
      try {
        const parsed = JSON.parse(row.result) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resultObj = parsed as Record<string, unknown>;
        }
      } catch {
        // Ignore truncated JSON envelopes.
      }
    } else if (row.result && typeof row.result === 'object' && !Array.isArray(row.result)) {
      resultObj = row.result as Record<string, unknown>;
    }
    if (resultObj?.success === false) continue;
    const dataObj =
      resultObj?.data && typeof resultObj.data === 'object' && !Array.isArray(resultObj.data)
        ? (resultObj.data as Record<string, unknown>)
        : resultObj;
    if (dataObj) {
      for (const key of ['sourcePath', 'path', 'filePath']) {
        const candidate = dataObj[key];
        if (typeof candidate === 'string' && candidate.trim()) paths.push(candidate.trim());
      }
    }
  }
  return paths;
}

export function actionPathsFromMetadata(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as { executedActions?: unknown };
    return extractActionReferencedPaths(parsed?.executedActions);
  } catch {
    return [];
  }
}

const DOWNLOAD_MIME_BY_EXT: Record<string, string> = {
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', // shell-neutral:allow - Office file extension and MIME type
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', // shell-neutral:allow - Office file extension and MIME type
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.zip': 'application/zip',
  '.7z': 'application/x-7z-compressed',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
};

export function downloadMimeForPath(filePath: string): string {
  return DOWNLOAD_MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Reads the structured failure detail off a rejected stream.
 *
 * `streamCoreLoopTurn` annotates its rejection; anything else (an abort, a
 * router-level error) carries none, which the renderer shows as its generic
 * card. Returns undefined rather than an empty object so the persisted
 * metadata omits the field entirely.
 */
export function readTurnFailureInfo(err: unknown): TurnFailureInfo | undefined {
  const info = (err as { failureInfo?: unknown })?.failureInfo;
  if (!info || typeof info !== 'object') return undefined;
  const record = info as Record<string, unknown>;
  const pick = (key: string): string | undefined =>
    typeof record[key] === 'string' && record[key] ? (record[key] as string) : undefined;
  const pickNumber = (key: string): number | undefined =>
    typeof record[key] === 'number' ? (record[key] as number) : undefined;
  const out: TurnFailureInfo = {
    errorKind: pick('errorKind'),
    proxy: pick('proxy'),
    attempts: pickNumber('attempts'),
    statusCode: pickNumber('statusCode'),
  };
  return Object.values(out).some((value) => value !== undefined) ? out : undefined;
}

/**
 * Parses a pagination-style query param (`?page=`, `?limit=`) into a finite
 * positive integer, falling back to `fallback` for missing/non-numeric input.
 */
export function parsePositiveIntParam(raw: string | null, fallback: number): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

/** Per-turn CoreLoop token budget override from environment. */
export function coreLoopBudgetTokensFromEnv(): number | undefined {
  const raw = process.env.DEEPPATH_CORELOOP_BUDGET_TOKENS;
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined;
}

/** Single-RPC timeout for sidecar `trace.fetch` payloads. */
export function traceFetchTimeoutMs(): number {
  const raw = process.env.DEEPPATH_TRACE_FETCH_TIMEOUT_MS;
  if (!raw) return 60_000;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 60_000;
}

const LOCAL_USER_BASE = {
  id: 'local',
  email: 'local@localhost',
  name: '本地用户',
  image: null as string | null,
  emailVerified: null as string | null,
  timezone: 'Asia/Shanghai',
  isAdmin: true,
};

/** Maximum raw history messages seeded from storage into a CoreLoop turn. */
export const HISTORY_SEED_LIMIT = 1000;

export function buildLocalApiUser() {
  const now = new Date().toISOString();
  return {
    ...LOCAL_USER_BASE,
    createdAt: now,
    updatedAt: now,
    membership: {
      isPro: true,
      level: 'local',
      expiresAt: null,
      benefits: {
        unlimitedChats: true,
        unlimitedAgents: true,
        unlimitedAutomations: true,
      },
    },
    settings: {
      timezone: 'Asia/Shanghai',
      language: 'zh-CN',
      theme: 'system',
    },
  };
}

export const LOCAL_USER = LOCAL_USER_BASE;

export const LOCAL_AGENT_ID = 'local-agent';

export function isRoundBoundaryHook(
  notice: { kind?: string; action?: unknown } | undefined,
): boolean {
  if (notice?.kind !== 'hook_action') return false;
  return notice.action === 'retry' || notice.action === 'narrate';
}

/**
 * `completionStatus` of a persisted assistant message, or null.
 *
 * Only the terminal assistant message's status decides whether Continue is
 * offered, so this reads the field and leaves the meaning to `resumableTurn`.
 */
export function readCompletionStatus(
  message: { messageMetadata?: string | null } | undefined,
): string | null {
  const raw = message?.messageMetadata;
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const status = (JSON.parse(raw) as { completionStatus?: unknown }).completionStatus;
    return typeof status === 'string' && status ? status : null;
  } catch {
    return null;
  }
}

/**
 * Extracts the fields a reconnecting indicator needs from a retry notice.
 */
export function readRetryNotice(
  notice:
    | {
        kind?: string;
        action?: unknown;
        delayMs?: unknown;
        round?: unknown;
        reason?: unknown;
        retryIndex?: unknown;
      }
    | undefined,
): { round?: number; delayMs?: number; reason?: string; retryIndex?: number } | null {
  if (notice?.kind !== 'hook_action' || notice.action !== 'retry') return null;
  return {
    ...(typeof notice.round === 'number' ? { round: notice.round } : {}),
    ...(typeof notice.delayMs === 'number' ? { delayMs: notice.delayMs } : {}),
    ...(typeof notice.reason === 'string' && notice.reason ? { reason: notice.reason } : {}),
    ...(typeof notice.retryIndex === 'number' ? { retryIndex: notice.retryIndex } : {}),
  };
}

export function buildLocalAgent() {
  const now = new Date().toISOString();
  return {
    id: LOCAL_AGENT_ID,
    userId: LOCAL_USER.id,
    machineId: 'local',
    name: '本地 Agent',
    platform: process.platform,
    hostname: 'localhost',
    shell: process.platform === 'win32' ? 'powershell' : 'zsh',
    osVersion: null,
    osArch: process.arch,
    isOnline: true,
    lastHeartbeat: now,
    capabilities: {
      shell: true,
      file: true,
      script: true,
      mcp: true,
    },
    createdAt: now,
    updatedAt: now,
  };
}

export function parseMessageMetadata(
  raw: string | null | undefined,
): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

export function persistedAgentIdFromMetadata(
  raw: string | null | undefined,
): string | undefined {
  const agentId = parseMessageMetadata(raw)?.agentId;
  return typeof agentId === 'string' && agentId ? agentId : undefined;
}

/** Rule path relative to the project root. A path outside that root keeps its base name. */
export function relativeRulePath(folderPath: string, file: string): string {
  if (!path.isAbsolute(file)) return file;
  const relative = path.relative(folderPath, file);
  if (
    !relative
    || relative === '..'
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) return path.basename(file);
  return relative;
}

/** Fork title in the caller's locale. */
export function forkTitle(source: string, requestedLocale: unknown): string {
  const title = (source || '新对话').trim() || '新对话';
  const locale = typeof requestedLocale === 'string' && requestedLocale.trim()
    ? requestedLocale
    : getLocale();
  return tFor(locale, '{title} (fork)', { title });
}

export function sameSettingsHost(
  left: string | undefined,
  right: string | undefined,
): boolean {
  if (!left || !right) return false;
  try {
    return new URL(left).host === new URL(right).host;
  } catch {
    return left === right;
  }
}

export function chatBusyResponse(): {
  status: 409;
  data: { code: 'chat_busy'; message: string };
} {
  return {
    status: 409,
    data: { code: 'chat_busy', message: '该会话正在另一个进程中运行' },
  };
}

export function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function sseData(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

export function toRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object') return {};
  return body as Record<string, unknown>;
}

export function safeJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function notFound(message: string): LocalBackendResponse {
  return {
    status: 404,
    data: { detail: message },
  };
}

export function badRequest(message: string): LocalBackendResponse {
  return {
    status: 400,
    data: { detail: message },
  };
}

/** Gentle fallback response for unimplemented routes in local mode. */
export function fallbackResponse(method: string, pathname: string): LocalBackendResponse {
  console.warn(`[local-backend] fallback ${method} ${pathname}`);

  if (method === 'GET') {
    if (
      pathname.endsWith('s') ||
      pathname.includes('/list') ||
      pathname.includes('/notifications')
    ) {
      return {
        status: 200,
        data: {
          items: [],
          list: [],
          data: [],
          total: 0,
          unreadCount: 0,
          unreadAutomations: [],
          notifications: [],
          pagination: { page: 1, limit: 50, total: 0, hasMore: false, totalPages: 1 },
        },
      };
    }
    return { status: 200, data: {} };
  }

  return {
    status: 200,
    data: { success: true, message: 'noop (local fallback)' },
  };
}

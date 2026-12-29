/**
 * Episodic session memory retrieval (`session_search` & `session_event_read`)
 * backed by SQLite FTS5 with strict `(tenant_id, user_id, workspace_id, cwd)`
 * isolation (Phase 32 R4).
 */
import type {
  SessionArchiveEventRow,
  SessionArchiveSearchRow,
  SessionArchiveSql,
} from '../storage/session-archive.js';

export const SESSION_SEARCH_TOOL_NAME = 'session_search';
export const SESSION_EVENT_READ_TOOL_NAME = 'session_event_read';
export const SESSION_QUERY_NOT_FOUND_OR_UNAUTHORIZED = 'SESSION_QUERY_NOT_FOUND_OR_UNAUTHORIZED';

export const SESSION_QUERY_TOOL_NAME_SET = new Set<string>([
  SESSION_SEARCH_TOOL_NAME,
  SESSION_EVENT_READ_TOOL_NAME,
]);

export const DEFAULT_SESSION_SEARCH_LIMIT = 5;
export const MAX_SESSION_SEARCH_LIMIT = 10;
export const DEFAULT_EVENT_READ_MAX_BYTES = 8 * 1024;
export const MAX_EVENT_NEIGHBORS = 3;

export const SESSION_QUERY_TOOL_SCHEMAS = [
  {
    name: SESSION_SEARCH_TOOL_NAME,
    description:
      'Search prior sessions within the current workspace by keyword (FTS5 full-text search). Excludes the active session.',
    mode: 'read' as const,
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: SESSION_EVENT_READ_TOOL_NAME,
    description:
      'Read exact verbatim content of a specific session event (including folded or compacted tool outputs from earlier in the current session or same-workspace prior sessions).',
    mode: 'read' as const,
    inputSchema: {
      type: 'object',
      required: ['session_id'],
      properties: {
        session_id: { type: 'string' },
        event_id: { type: 'string' },
        query: { type: 'string' },
        neighbors: { type: 'number' },
      },
    },
  },
];

export interface SessionArchiveEventInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly chatId: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly title?: string;
  readonly seq: number;
  readonly role: string;
  readonly toolName?: string | null;
  readonly content: string;
  readonly createdAt?: number;
}

export interface SessionQueryScope {
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly currentChatId: string;
}

export interface SessionSearchHit {
  readonly session_id: string;
  readonly title: string;
  readonly updated_at: number;
  readonly top_event_id: string;
  readonly role: string;
  readonly snippet: string;
}

export interface SessionSearchResult {
  readonly success: true;
  readonly hits: SessionSearchHit[];
  readonly truncated: boolean;
  readonly hint?: string;
}

export interface SessionEventNeighbor {
  readonly event_id: string;
  readonly seq: number;
  readonly role: string;
  readonly tool_name: string | null;
  readonly preview: string;
}

export type SessionEventReadResult =
  | {
      readonly success: true;
      readonly session_id: string;
      readonly event_id: string;
      readonly seq: number;
      readonly role: string;
      readonly tool_name: string | null;
      readonly content: string;
      readonly truncated: boolean;
      readonly total_bytes: number;
      readonly neighbors: SessionEventNeighbor[];
    }
  | {
      readonly success: false;
      readonly code: typeof SESSION_QUERY_NOT_FOUND_OR_UNAUTHORIZED;
      readonly error: string;
    };

function truncateHeadTailBytes(
  text: string,
  maxBytes: number,
): { content: string; truncated: boolean; totalBytes: number } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return { content: text, truncated: false, totalBytes: buf.length };
  }
  const half = Math.max(256, Math.floor((maxBytes - 96) / 2));
  const head = buf.subarray(0, half).toString('utf8');
  const tail = buf.subarray(buf.length - half).toString('utf8');
  return {
    content: `${head}\n...[truncated ${buf.length - half * 2} bytes of ${buf.length} total bytes]...\n${tail}`,
    truncated: true,
    totalBytes: buf.length,
  };
}

function buildFtsMatchQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((tok) => tok.replace(/["'()*^:]/g, '').trim())
    .filter((tok) => tok.length > 0);
  if (tokens.length === 0) return '';
  return tokens.map((tok) => `"${tok}"`).join(' ');
}

function makeSnippet(content: string, query: string, maxLen = 220): string {
  const clean = content.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const qLower = query.trim().toLowerCase();
  const idx = qLower ? clean.toLowerCase().indexOf(qLower) : -1;
  if (idx < 0) return `${clean.slice(0, maxLen - 3)}...`;
  const start = Math.max(0, idx - Math.floor(maxLen / 3));
  const slice = clean.slice(start, start + maxLen);
  return `${start > 0 ? '...' : ''}${slice}${start + maxLen < clean.length ? '...' : ''}`;
}

export class SessionArchiveStore {
  constructor(private readonly archive: SessionArchiveSql) {}

  recordEvent(event: SessionArchiveEventInput): void {
    this.recordEventsBatch([event]);
  }

  recordEventsBatch(events: ReadonlyArray<SessionArchiveEventInput>): void {
    if (events.length === 0) return;
    this.archive.recordEventsBatch(
      events.map((item) => ({
        eventId: item.eventId,
        tenantId: item.tenantId,
        userId: item.userId,
        chatId: item.chatId,
        workspaceId: item.workspaceId || '',
        cwd: item.cwd || '',
        title: item.title || '',
        seq: item.seq,
        role: item.role,
        toolName: item.toolName ?? null,
        content: item.content,
        createdAt: item.createdAt ?? Date.now(),
      })),
    );
  }

  searchSessions(options: {
    readonly scope: SessionQueryScope;
    readonly query: string;
    readonly limit?: number;
  }): SessionSearchResult {
    const rawQuery = options.query.trim();
    if (!rawQuery) {
      return { success: true, hits: [], truncated: false };
    }
    const limit = Math.max(
      1,
      Math.min(MAX_SESSION_SEARCH_LIMIT, Math.floor(options.limit ?? DEFAULT_SESSION_SEARCH_LIMIT)),
    );
    const { tenantId, userId, workspaceId, cwd, currentChatId } = options.scope;

    // Unbound sessions (no workspaceId & no cwd) may only search their own history;
    // since session_search excludes currentChatId, an unbound session returns empty.
    if (!workspaceId && !cwd) {
      return { success: true, hits: [], truncated: false };
    }

    const ftsQuery = buildFtsMatchQuery(rawQuery);
    const scopeFilter = { tenantId, userId, workspaceId, cwd };

    let rows: SessionArchiveSearchRow[] = [];
    if (ftsQuery) {
      rows = this.archive.searchFts(ftsQuery, scopeFilter, currentChatId, (limit + 1) * 4);
    }

    // CJK / unspaced substring fallback inside the exact same isolation boundary
    if (rows.length === 0) {
      const likePattern = `%${rawQuery.replace(/[%_\\]/g, '\\$&')}%`;
      rows = this.archive.searchLike(likePattern, scopeFilter, currentChatId, (limit + 1) * 4);
    }

    // Deduplicate by chat_id keeping the top-ranked hit per session
    const hits: SessionSearchHit[] = [];
    const seenChats = new Set<string>();
    let truncated = false;
    for (const row of rows) {
      if (seenChats.has(row.chat_id)) continue;
      seenChats.add(row.chat_id);
      if (hits.length >= limit) {
        truncated = true;
        break;
      }
      hits.push({
        session_id: row.chat_id,
        title: row.title || row.chat_id,
        updated_at: row.created_at,
        top_event_id: row.event_id,
        role: row.role,
        snippet: makeSnippet(row.content, rawQuery),
      });
    }

    return {
      success: true,
      hits,
      truncated,
      ...(truncated
        ? { hint: 'More matching sessions exist. Narrow your query keywords for more specific results.' }
        : {}),
    };
  }

  readSessionEvent(options: {
    readonly scope: SessionQueryScope;
    readonly sessionId: string;
    readonly eventId?: string;
    readonly query?: string;
    readonly neighbors?: number;
    readonly maxBytes?: number;
  }): SessionEventReadResult {
    const { tenantId, userId, workspaceId, cwd, currentChatId } = options.scope;
    const isUnbound = !workspaceId && !cwd;

    // Unbound sessions may only read their own current session
    if (isUnbound && options.sessionId !== currentChatId) {
      return {
        success: false,
        code: SESSION_QUERY_NOT_FOUND_OR_UNAUTHORIZED,
        error: 'Session not found or not accessible in current workspace.',
      };
    }

    const scopeFilter = { tenantId, userId, workspaceId, cwd };

    let target: SessionArchiveEventRow | undefined;
    if (options.eventId) {
      target = this.archive.getEvent(options.sessionId, options.eventId, scopeFilter);
    } else if (options.query && options.query.trim()) {
      const likePattern = `%${options.query.trim().replace(/[%_\\]/g, '\\$&')}%`;
      target = this.archive.findEventByContent(options.sessionId, likePattern, scopeFilter);
    } else {
      target = this.archive.latestEvent(options.sessionId, scopeFilter);
    }

    if (!target) {
      return {
        success: false,
        code: SESSION_QUERY_NOT_FOUND_OR_UNAUTHORIZED,
        error: 'Session not found or not accessible in current workspace.',
      };
    }

    const neighborRadius = Math.max(
      0,
      Math.min(MAX_EVENT_NEIGHBORS, Math.floor(options.neighbors ?? 1)),
    );
    const neighborRows =
      neighborRadius > 0
        ? this.archive.neighborEvents(
            options.sessionId,
            scopeFilter,
            target.seq - neighborRadius,
            target.seq + neighborRadius,
            target.event_id,
          )
        : [];

    const bounded = truncateHeadTailBytes(
      target.content,
      options.maxBytes ?? DEFAULT_EVENT_READ_MAX_BYTES,
    );

    return {
      success: true,
      session_id: target.chat_id,
      event_id: target.event_id,
      seq: target.seq,
      role: target.role,
      tool_name: target.tool_name,
      content: bounded.content,
      truncated: bounded.truncated,
      total_bytes: bounded.totalBytes,
      neighbors: neighborRows.map((n) => ({
        event_id: n.event_id,
        seq: n.seq,
        role: n.role,
        tool_name: n.tool_name,
        preview: makeSnippet(n.content, '', 160),
      })),
    };
  }
}

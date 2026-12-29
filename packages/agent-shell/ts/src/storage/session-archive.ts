/**
 * SQLite FTS5 access for episodic session archive search and event reads.
 *
 * SessionArchiveStore owns isolation policy and result shaping; this module
 * owns the host-database statements so agent-shell memory code stays off the
 * StorageDriver boundary.
 */
import type Database from 'better-sqlite3';

export interface SessionArchiveEventRecord {
  readonly eventId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly chatId: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly title: string;
  readonly seq: number;
  readonly role: string;
  readonly toolName: string | null;
  readonly content: string;
  readonly createdAt: number;
}

export interface SessionArchiveSearchRow {
  readonly chat_id: string;
  readonly title: string;
  readonly event_id: string;
  readonly role: string;
  readonly content: string;
  readonly created_at: number;
}

export interface SessionArchiveEventRow {
  readonly event_id: string;
  readonly chat_id: string;
  readonly seq: number;
  readonly role: string;
  readonly tool_name: string | null;
  readonly content: string;
}

export interface SessionArchiveNeighborRow {
  readonly event_id: string;
  readonly seq: number;
  readonly role: string;
  readonly tool_name: string | null;
  readonly content: string;
}

export interface SessionArchiveScopeFilter {
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly cwd: string;
}

/** Host-database operations used by episodic session retrieval. */
export interface SessionArchiveSql {
  recordEventsBatch(events: ReadonlyArray<SessionArchiveEventRecord>): void;
  searchFts(
    ftsQuery: string,
    scope: SessionArchiveScopeFilter,
    currentChatId: string,
    limit: number,
  ): SessionArchiveSearchRow[];
  searchLike(
    likePattern: string,
    scope: SessionArchiveScopeFilter,
    currentChatId: string,
    limit: number,
  ): SessionArchiveSearchRow[];
  getEvent(
    sessionId: string,
    eventId: string,
    scope: SessionArchiveScopeFilter,
  ): SessionArchiveEventRow | undefined;
  findEventByContent(
    sessionId: string,
    likePattern: string,
    scope: SessionArchiveScopeFilter,
  ): SessionArchiveEventRow | undefined;
  latestEvent(
    sessionId: string,
    scope: SessionArchiveScopeFilter,
  ): SessionArchiveEventRow | undefined;
  neighborEvents(
    sessionId: string,
    scope: SessionArchiveScopeFilter,
    seqFrom: number,
    seqTo: number,
    excludeEventId: string,
  ): SessionArchiveNeighborRow[];
}

export class SqliteSessionArchiveStore implements SessionArchiveSql {
  constructor(private readonly db: Database.Database) {
    this.ensureSchema();
  }

  ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_event_archive (
        event_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        tool_name TEXT,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sea_chat_seq
        ON session_event_archive(chat_id, seq);

      CREATE INDEX IF NOT EXISTS idx_sea_scope
        ON session_event_archive(tenant_id, user_id, workspace_id, cwd);

      CREATE VIRTUAL TABLE IF NOT EXISTS session_event_fts USING fts5(
        title,
        content,
        chat_id UNINDEXED,
        event_id UNINDEXED,
        tenant_id UNINDEXED,
        user_id UNINDEXED,
        workspace_id UNINDEXED,
        cwd UNINDEXED,
        role UNINDEXED,
        tokenize = 'unicode61 remove_diacritics 2'
      );
    `);
  }

  recordEventsBatch(events: ReadonlyArray<SessionArchiveEventRecord>): void {
    if (events.length === 0) return;
    const insertArchive = this.db.prepare(`
      INSERT OR REPLACE INTO session_event_archive (
        event_id, tenant_id, user_id, chat_id, workspace_id, cwd, title,
        seq, role, tool_name, content, created_at
      ) VALUES (
        @eventId, @tenantId, @userId, @chatId, @workspaceId, @cwd, @title,
        @seq, @role, @toolName, @content, @createdAt
      )
    `);
    const deleteFts = this.db.prepare(`DELETE FROM session_event_fts WHERE event_id = ?`);
    const insertFts = this.db.prepare(`
      INSERT INTO session_event_fts (
        title, content, chat_id, event_id, tenant_id, user_id, workspace_id, cwd, role
      ) VALUES (
        @title, @content, @chatId, @eventId, @tenantId, @userId, @workspaceId, @cwd, @role
      )
    `);

    const tx = this.db.transaction((batch: ReadonlyArray<SessionArchiveEventRecord>) => {
      for (const item of batch) {
        insertArchive.run(item);
        deleteFts.run(item.eventId);
        insertFts.run(item);
      }
    });
    tx(events);
  }

  searchFts(
    ftsQuery: string,
    scope: SessionArchiveScopeFilter,
    currentChatId: string,
    limit: number,
  ): SessionArchiveSearchRow[] {
    try {
      return this.db
        .prepare(
          `
            SELECT a.chat_id, a.title, a.event_id, a.role, a.content, a.created_at
            FROM session_event_fts f
            JOIN session_event_archive a ON a.event_id = f.event_id
            WHERE session_event_fts MATCH ?
              AND a.tenant_id = ?
              AND a.user_id = ?
              AND a.workspace_id = ?
              AND a.cwd = ?
              AND a.chat_id != ?
            ORDER BY bm25(session_event_fts), a.created_at DESC
            LIMIT ?
          `,
        )
        .all(
          ftsQuery,
          scope.tenantId,
          scope.userId,
          scope.workspaceId,
          scope.cwd,
          currentChatId,
          limit,
        ) as SessionArchiveSearchRow[];
    } catch {
      return [];
    }
  }

  searchLike(
    likePattern: string,
    scope: SessionArchiveScopeFilter,
    currentChatId: string,
    limit: number,
  ): SessionArchiveSearchRow[] {
    return this.db
      .prepare(
        `
          SELECT chat_id, title, event_id, role, content, created_at
          FROM session_event_archive
          WHERE tenant_id = ?
            AND user_id = ?
            AND workspace_id = ?
            AND cwd = ?
            AND chat_id != ?
            AND (content LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')
          ORDER BY created_at DESC
          LIMIT ?
        `,
      )
      .all(
        scope.tenantId,
        scope.userId,
        scope.workspaceId,
        scope.cwd,
        currentChatId,
        likePattern,
        likePattern,
        limit,
      ) as SessionArchiveSearchRow[];
  }

  getEvent(
    sessionId: string,
    eventId: string,
    scope: SessionArchiveScopeFilter,
  ): SessionArchiveEventRow | undefined {
    return this.db
      .prepare(
        `
          SELECT event_id, chat_id, seq, role, tool_name, content
          FROM session_event_archive
          WHERE chat_id = ?
            AND event_id = ?
            AND tenant_id = ?
            AND user_id = ?
            AND workspace_id = ?
            AND cwd = ?
          LIMIT 1
        `,
      )
      .get(
        sessionId,
        eventId,
        scope.tenantId,
        scope.userId,
        scope.workspaceId,
        scope.cwd,
      ) as SessionArchiveEventRow | undefined;
  }

  findEventByContent(
    sessionId: string,
    likePattern: string,
    scope: SessionArchiveScopeFilter,
  ): SessionArchiveEventRow | undefined {
    return this.db
      .prepare(
        `
          SELECT event_id, chat_id, seq, role, tool_name, content
          FROM session_event_archive
          WHERE chat_id = ?
            AND tenant_id = ?
            AND user_id = ?
            AND workspace_id = ?
            AND cwd = ?
            AND content LIKE ? ESCAPE '\\'
          ORDER BY seq ASC
          LIMIT 1
        `,
      )
      .get(
        sessionId,
        scope.tenantId,
        scope.userId,
        scope.workspaceId,
        scope.cwd,
        likePattern,
      ) as SessionArchiveEventRow | undefined;
  }

  latestEvent(
    sessionId: string,
    scope: SessionArchiveScopeFilter,
  ): SessionArchiveEventRow | undefined {
    return this.db
      .prepare(
        `
          SELECT event_id, chat_id, seq, role, tool_name, content
          FROM session_event_archive
          WHERE chat_id = ?
            AND tenant_id = ?
            AND user_id = ?
            AND workspace_id = ?
            AND cwd = ?
          ORDER BY seq DESC
          LIMIT 1
        `,
      )
      .get(
        sessionId,
        scope.tenantId,
        scope.userId,
        scope.workspaceId,
        scope.cwd,
      ) as SessionArchiveEventRow | undefined;
  }

  neighborEvents(
    sessionId: string,
    scope: SessionArchiveScopeFilter,
    seqFrom: number,
    seqTo: number,
    excludeEventId: string,
  ): SessionArchiveNeighborRow[] {
    return this.db
      .prepare(
        `
              SELECT event_id, seq, role, tool_name, content
              FROM session_event_archive
              WHERE chat_id = ?
                AND tenant_id = ?
                AND user_id = ?
                AND workspace_id = ?
                AND cwd = ?
                AND seq BETWEEN ? AND ?
                AND event_id != ?
              ORDER BY seq ASC
            `,
      )
      .all(
        sessionId,
        scope.tenantId,
        scope.userId,
        scope.workspaceId,
        scope.cwd,
        seqFrom,
        seqTo,
        excludeEventId,
      ) as SessionArchiveNeighborRow[];
  }
}

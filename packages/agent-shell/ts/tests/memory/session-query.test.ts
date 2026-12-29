import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  SESSION_QUERY_NOT_FOUND_OR_UNAUTHORIZED,
  SessionArchiveStore,
} from '../../src/memory/session-query.js';
import { SqliteSessionArchiveStore } from '../../src/storage/session-archive.js';

describe('Phase 32 R4: Episodic Session Memory Retrieval (FTS5 + Strict Workspace Isolation)', () => {
  let tempDir: string;
  let db: Database.Database;
  let archive: SessionArchiveStore;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'steerable-p32-r4-'));
    db = new Database(path.join(tempDir, 'archive.sqlite'));
    archive = new SessionArchiveStore(new SqliteSessionArchiveStore(db));
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('T-R4-01: searches same-workspace prior sessions in English and Chinese (CJK fallback) and excludes current session', () => {
    archive.recordEventsBatch([
      {
        eventId: 'ev-1',
        tenantId: 't1',
        userId: 'alice',
        chatId: 'chat-old-1',
        workspaceId: 'ws-app',
        cwd: '/repo/app',
        title: 'Migrate Postgres connection pool',
        seq: 1,
        role: 'assistant',
        content: 'Switched pgBouncer to transaction pooling mode on port 6432.',
        createdAt: 1000,
      },
      {
        eventId: 'ev-2',
        tenantId: 't1',
        userId: 'alice',
        chatId: 'chat-old-2',
        workspaceId: 'ws-app',
        cwd: '/repo/app',
        title: '排查打包失败问题',
        seq: 1,
        role: 'tool',
        toolName: 'bash',
        content: '发现根因是缓存目录权限不足导致编译中断，已改为临时目录构建。',
        createdAt: 2000,
      },
      {
        eventId: 'ev-curr',
        tenantId: 't1',
        userId: 'alice',
        chatId: 'chat-active',
        workspaceId: 'ws-app',
        cwd: '/repo/app',
        title: 'Active session',
        seq: 1,
        role: 'user',
        content: 'pgBouncer transaction pooling question',
        createdAt: 3000,
      },
    ]);

    const scope = {
      tenantId: 't1',
      userId: 'alice',
      workspaceId: 'ws-app',
      cwd: '/repo/app',
      currentChatId: 'chat-active',
    };

    // English FTS5 search excludes currentChatId
    const en = archive.searchSessions({ scope, query: 'pgBouncer 6432' });
    expect(en.hits).toHaveLength(1);
    expect(en.hits[0].session_id).toBe('chat-old-1');
    expect(en.hits[0].top_event_id).toBe('ev-1');

    // Chinese phrase CJK fallback search
    const zh = archive.searchSessions({ scope, query: '缓存目录权限不足' });
    expect(zh.hits).toHaveLength(1);
    expect(zh.hits[0].session_id).toBe('chat-old-2');
    expect(zh.hits[0].snippet).toContain('缓存目录权限不足');
  });

  it('T-R4-02: session_event_read retrieves folded tool output verbatim from current session with 8 KiB cap and neighbors', () => {
    const hugeTraceback = `HEADER_START\n${'E'.repeat(12_000)}\nTAIL_CAUSE: ECONNREFUSED`;
    archive.recordEventsBatch([
      {
        eventId: 'e-1',
        tenantId: 't1',
        userId: 'alice',
        chatId: 'chat-active',
        workspaceId: 'ws-app',
        cwd: '/repo/app',
        seq: 1,
        role: 'assistant',
        content: 'Running integration suite now.',
      },
      {
        eventId: 'e-2',
        tenantId: 't1',
        userId: 'alice',
        chatId: 'chat-active',
        workspaceId: 'ws-app',
        cwd: '/repo/app',
        seq: 2,
        role: 'tool',
        toolName: 'bash',
        content: hugeTraceback,
      },
      {
        eventId: 'e-3',
        tenantId: 't1',
        userId: 'alice',
        chatId: 'chat-active',
        workspaceId: 'ws-app',
        cwd: '/repo/app',
        seq: 3,
        role: 'assistant',
        content: 'Saw connection error; checking service port.',
      },
    ]);

    const res = archive.readSessionEvent({
      scope: {
        tenantId: 't1',
        userId: 'alice',
        workspaceId: 'ws-app',
        cwd: '/repo/app',
        currentChatId: 'chat-active',
      },
      sessionId: 'chat-active',
      eventId: 'e-2',
      neighbors: 1,
    });

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.truncated).toBe(true);
      expect(Buffer.byteLength(res.content, 'utf8')).toBeLessThanOrEqual(8 * 1024 + 128);
      expect(res.content).toContain('HEADER_START');
      expect(res.content).toContain('TAIL_CAUSE: ECONNREFUSED');
      expect(res.neighbors.map((n) => n.event_id)).toEqual(['e-1', 'e-3']);
    }
  });

  it('T-R4-03 & T-R4-04: enforces strict cwd/workspace/user isolation and returns identical error for missing vs unauthorized sessions', () => {
    archive.recordEventsBatch([
      {
        eventId: 'secret-ev',
        tenantId: 't1',
        userId: 'alice',
        chatId: 'chat-other-ws',
        workspaceId: 'ws-secret',
        cwd: '/repo/secret',
        title: 'Secret Launch Plan',
        seq: 1,
        role: 'assistant',
        content: 'Confidential codename: ORION-42',
      },
      {
        eventId: 'bob-ev',
        tenantId: 't1',
        userId: 'bob',
        chatId: 'chat-bob',
        workspaceId: 'ws-app',
        cwd: '/repo/app',
        title: 'Bob notes',
        seq: 1,
        role: 'assistant',
        content: 'Confidential codename: ORION-42',
      },
    ]);

    const aliceScope = {
      tenantId: 't1',
      userId: 'alice',
      workspaceId: 'ws-app',
      cwd: '/repo/app',
      currentChatId: 'chat-alice',
    };

    // Cannot search across workspace or across user
    const search = archive.searchSessions({ scope: aliceScope, query: 'ORION-42' });
    expect(search.hits).toHaveLength(0);

    // Unauthorized session vs nonexistent session produce identical error code & message
    const unauth = archive.readSessionEvent({
      scope: aliceScope,
      sessionId: 'chat-other-ws',
      eventId: 'secret-ev',
    });
    const missing = archive.readSessionEvent({
      scope: aliceScope,
      sessionId: 'chat-does-not-exist',
      eventId: 'missing-ev',
    });
    expect(unauth.success).toBe(false);
    expect(missing.success).toBe(false);
    if (!unauth.success && !missing.success) {
      expect(unauth.code).toBe(SESSION_QUERY_NOT_FOUND_OR_UNAUTHORIZED);
      expect(missing.code).toBe(SESSION_QUERY_NOT_FOUND_OR_UNAUTHORIZED);
      expect(unauth.error).toBe(missing.error);
    }

    // T-R4-04: unbound session cannot scan workspace sessions
    const unboundScope = {
      tenantId: 't1',
      userId: 'alice',
      workspaceId: '',
      cwd: '',
      currentChatId: 'chat-unbound',
    };
    expect(archive.searchSessions({ scope: unboundScope, query: 'ORION-42' }).hits).toHaveLength(0);
    const unboundReadOther = archive.readSessionEvent({
      scope: unboundScope,
      sessionId: 'chat-other-ws',
    });
    expect(unboundReadOther.success).toBe(false);
  });
});

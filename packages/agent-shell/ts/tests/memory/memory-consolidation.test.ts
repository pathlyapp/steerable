import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { SqliteScopedStore } from '../../src/storage/index.js';
import { SqliteMemoryConsolidationStore } from '../../src/storage/memory-consolidation.js';
import { MemoryStore } from '../../src/memory/store.js';
import {
  buildMemoryTurnInjection,
  resetMemorySnapshotsForTests,
} from '../../src/memory/injector.js';
import { MemoryConsolidator } from '../../src/memory/consolidator.js';

describe('Phase 32 R5: Background Phase-2 Memory Consolidation & Rollbackable Snapshots', () => {
  let tempDir: string;
  let prevUserDataDir: string | undefined;
  let db: Database.Database;
  let store: SqliteScopedStore;
  let memoryStore: MemoryStore;
  let consolidator: MemoryConsolidator;

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'steerable-p32-r5-'));
    prevUserDataDir = process.env.DEEPPATH_USER_DATA_DIR;
    process.env.DEEPPATH_USER_DATA_DIR = tempDir;
    resetMemorySnapshotsForTests();
    db = new Database(path.join(tempDir, 'host.sqlite'));
    db.pragma('foreign_keys = ON');
    store = new SqliteScopedStore(db, { tenantId: 'tenant-acme', userId: 'alice' });
    await store.initialize();
    memoryStore = new MemoryStore(store);
    await memoryStore.setPermissionMode('auto');
    consolidator = new MemoryConsolidator(new SqliteMemoryConsolidationStore(db), memoryStore);
  });

  afterEach(() => {
    db.close();
    if (prevUserDataDir === undefined) delete process.env.DEEPPATH_USER_DATA_DIR;
    else process.env.DEEPPATH_USER_DATA_DIR = prevUserDataDir;
    rmSync(tempDir, { recursive: true, force: true });
    resetMemorySnapshotsForTests();
  });

  it('T-R5-01: SQLite lease lock guarantees only one concurrent worker runs for the same scope', async () => {
    await memoryStore.writeDocument({
      scope: 'workspace',
      scopeId: 'ws-lock',
      contentMarkdown: '- Rule A\n- Rule A duplicate\n',
    });

    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = consolidator.consolidate({
      scope: 'workspace',
      scopeId: 'ws-lock',
      force: true,
      ownerId: 'worker-1',
      planner: async () => {
        await firstBlocked;
        return {
          mergedIndexMd: '- Rule A',
          summary: 'Deduplicated Rule A',
        };
      },
    });

    // Give p1 a tick to acquire the SQLite lease
    await new Promise((r) => setTimeout(r, 10));

    const r2 = await consolidator.consolidate({
      scope: 'workspace',
      scopeId: 'ws-lock',
      force: true,
      ownerId: 'worker-2',
      planner: async () => ({ mergedIndexMd: '- Should not run', summary: 'nope' }),
    });
    expect(r2.status).toBe('skipped_lease_held');

    releaseFirst();
    const r1 = await p1;
    expect(r1.status).toBe('consolidated');
  });

  it('T-R5-02 & T-R5-04: deduplicates, offloads verbose details to topics/*.md, records snapshot, and rolls back cleanly with cross-session delta', async () => {
    const initialMd = [
      '- Always run vitest before pushing',
      '- Run vitest before every git push',
      '- Postgres migration notes: use pgBouncer port 6432 with transaction pooling and disable prepared statements.',
    ].join('\n');

    await memoryStore.writeDocument({
      scope: 'workspace',
      scopeId: 'ws-cons',
      contentMarkdown: initialMd,
    });

    // Active chat captures snapshot before consolidation
    await buildMemoryTurnInjection({
      memoryStore,
      chatId: 'chat-live',
      workspaceId: 'ws-cons',
      turnId: 't1',
    });

    const res = await consolidator.consolidate({
      scope: 'workspace',
      scopeId: 'ws-cons',
      force: true,
      planner: async () => ({
        mergedIndexMd: [
          '- Always run vitest before pushing',
          '- See topics/postgres.md for pgBouncer migration notes',
        ].join('\n'),
        topicMigrations: [
          {
            topic: 'postgres',
            content:
              '# Postgres\n- Use pgBouncer port 6432 with transaction pooling and disable prepared statements.\n',
          },
        ],
        summary: 'Merged duplicate vitest rules and offloaded Postgres details to topics/postgres.md',
      }),
    });

    expect(res.status).toBe('consolidated');
    if (res.status !== 'consolidated') return;

    const topicMd = await memoryStore.readTopic({
      scope: 'workspace',
      scopeId: 'ws-cons',
      topicName: 'postgres',
    });
    expect(topicMd).toContain('pgBouncer port 6432');

    const snaps = consolidator.listSnapshots({ scope: 'workspace', scopeId: 'ws-cons' });
    expect(snaps).toHaveLength(1);
    expect(snaps[0].movedTopics).toEqual(['postgres']);

    // Rollback restores exact pre-consolidation markdown and notifies active session
    const rb = await consolidator.rollbackSnapshot({
      snapshotId: res.snapshot.snapshotId,
      scope: 'workspace',
      scopeId: 'ws-cons',
    });
    expect(rb.restored).toBe(true);
    const restoredDoc = await memoryStore.readDocument({
      scope: 'workspace',
      scopeId: 'ws-cons',
    });
    expect(restoredDoc.contentMarkdown).toBe(initialMd);

    const turn2 = await buildMemoryTurnInjection({
      memoryStore,
      chatId: 'chat-live',
      workspaceId: 'ws-cons',
      turnId: 't2',
    });
    expect(turn2.tailDeltaNotice).toContain('[memory delta]');
  });

  it('T-R5-03: aborts consolidation if a human edited MEMORY.md concurrently (baseHash mismatch)', async () => {
    await memoryStore.writeDocument({
      scope: 'workspace',
      scopeId: 'ws-race',
      contentMarkdown: '- Old rule',
    });

    const res = await consolidator.consolidate({
      scope: 'workspace',
      scopeId: 'ws-race',
      force: true,
      planner: async () => {
        // Simulate human editing MEMORY.md while the background LLM was thinking
        await memoryStore.writeDocument({
          scope: 'workspace',
          scopeId: 'ws-race',
          contentMarkdown: '- Human updated rule (must not be overwritten)',
          isHumanEdit: true,
        });
        return {
          mergedIndexMd: '- Stale consolidated output',
          summary: 'Stale merge',
        };
      },
    });

    expect(res.status).toBe('aborted_concurrent_human_edit');
    const doc = await memoryStore.readDocument({ scope: 'workspace', scopeId: 'ws-race' });
    expect(doc.contentMarkdown).toBe('- Human updated rule (must not be overwritten)');
  });
});

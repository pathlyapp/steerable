/**
 * SQLite access for Memory v2 consolidation jobs and rollback snapshots.
 *
 * MemoryConsolidator owns lease policy and document writes; this module owns
 * the host-database statements so agent-shell memory code stays off the
 * StorageDriver boundary.
 */
import type Database from 'better-sqlite3';

export interface MemoryConsolidationJobRow {
  readonly dirty_count: number;
  readonly cooldown_until: number;
}

export interface MemoryConsolidationSnapshotRow {
  readonly snapshot_id: string;
  readonly scope_key: string;
  readonly created_at: number;
  readonly before_index_md: string;
  readonly after_index_md: string;
  readonly moved_topics_json: string;
  readonly summary: string;
}

export interface MemoryConsolidationSnapshotInsert {
  readonly snapshotId: string;
  readonly scopeKey: string;
  readonly createdAt: number;
  readonly beforeIndexMd: string;
  readonly afterIndexMd: string;
  readonly movedTopicsJson: string;
  readonly summary: string;
}

/** Host-database operations used by background memory consolidation. */
export interface MemoryConsolidationSql {
  markDirty(scopeKey: string, delta: number): void;
  acquireLease(scopeKey: string, ownerId: string, expiresAt: number, now: number): boolean;
  releaseLease(scopeKey: string, ownerId: string): void;
  getJob(scopeKey: string): MemoryConsolidationJobRow | undefined;
  insertSnapshot(snapshot: MemoryConsolidationSnapshotInsert): void;
  pruneSnapshots(scopeKey: string, keep: number): void;
  markSucceeded(scopeKey: string, now: number): void;
  getFailCount(scopeKey: string): number;
  markFailed(scopeKey: string, failCount: number, cooldownUntil: number): void;
  listSnapshots(scopeKey: string, limit: number): MemoryConsolidationSnapshotRow[];
  readSnapshotBeforeIndex(snapshotId: string, scopeKey: string): string | undefined;
}

export class SqliteMemoryConsolidationStore implements MemoryConsolidationSql {
  constructor(private readonly db: Database.Database) {
    this.ensureSchema();
  }

  ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_consolidation_jobs (
        scope_key TEXT PRIMARY KEY,
        lease_owner TEXT,
        lease_expires_at INTEGER NOT NULL DEFAULT 0,
        dirty_count INTEGER NOT NULL DEFAULT 0,
        last_run_at INTEGER NOT NULL DEFAULT 0,
        fail_count INTEGER NOT NULL DEFAULT 0,
        cooldown_until INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS memory_consolidation_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        before_index_md TEXT NOT NULL,
        after_index_md TEXT NOT NULL,
        moved_topics_json TEXT NOT NULL,
        summary TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_mcs_scope_time
        ON memory_consolidation_snapshots(scope_key, created_at DESC);
    `);
  }

  markDirty(scopeKey: string, delta: number): void {
    this.db
      .prepare(
        `
        INSERT INTO memory_consolidation_jobs (scope_key, dirty_count)
        VALUES (?, ?)
        ON CONFLICT(scope_key) DO UPDATE SET dirty_count = dirty_count + excluded.dirty_count
      `,
      )
      .run(scopeKey, Math.max(1, delta));
  }

  acquireLease(scopeKey: string, ownerId: string, expiresAt: number, now: number): boolean {
    this.db
      .prepare(
        `
        INSERT OR IGNORE INTO memory_consolidation_jobs (scope_key, lease_expires_at)
        VALUES (?, 0)
      `,
      )
      .run(scopeKey);
    const res = this.db
      .prepare(
        `
        UPDATE memory_consolidation_jobs
        SET lease_owner = ?, lease_expires_at = ?
        WHERE scope_key = ? AND lease_expires_at <= ?
      `,
      )
      .run(ownerId, expiresAt, scopeKey, now);
    return res.changes === 1;
  }

  releaseLease(scopeKey: string, ownerId: string): void {
    this.db
      .prepare(
        `
        UPDATE memory_consolidation_jobs
        SET lease_owner = NULL, lease_expires_at = 0
        WHERE scope_key = ? AND lease_owner = ?
      `,
      )
      .run(scopeKey, ownerId);
  }

  getJob(scopeKey: string): MemoryConsolidationJobRow | undefined {
    return this.db
      .prepare(
        `SELECT dirty_count, cooldown_until FROM memory_consolidation_jobs WHERE scope_key = ?`,
      )
      .get(scopeKey) as MemoryConsolidationJobRow | undefined;
  }

  insertSnapshot(snapshot: MemoryConsolidationSnapshotInsert): void {
    this.db
      .prepare(
        `
        INSERT INTO memory_consolidation_snapshots (
          snapshot_id, scope_key, created_at, before_index_md, after_index_md,
          moved_topics_json, summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        snapshot.snapshotId,
        snapshot.scopeKey,
        snapshot.createdAt,
        snapshot.beforeIndexMd,
        snapshot.afterIndexMd,
        snapshot.movedTopicsJson,
        snapshot.summary,
      );
  }

  pruneSnapshots(scopeKey: string, keep: number): void {
    this.db
      .prepare(
        `
        DELETE FROM memory_consolidation_snapshots
        WHERE scope_key = ?
          AND snapshot_id NOT IN (
            SELECT snapshot_id FROM memory_consolidation_snapshots
            WHERE scope_key = ?
            ORDER BY created_at DESC
            LIMIT ?
          )
      `,
      )
      .run(scopeKey, scopeKey, keep);
  }

  markSucceeded(scopeKey: string, now: number): void {
    this.db
      .prepare(
        `
        UPDATE memory_consolidation_jobs
        SET dirty_count = 0, last_run_at = ?, fail_count = 0, cooldown_until = 0
        WHERE scope_key = ?
      `,
      )
      .run(now, scopeKey);
  }

  getFailCount(scopeKey: string): number {
    return (
      (
        this.db
          .prepare(`SELECT fail_count FROM memory_consolidation_jobs WHERE scope_key = ?`)
          .get(scopeKey) as { fail_count: number } | undefined
      )?.fail_count ?? 0
    );
  }

  markFailed(scopeKey: string, failCount: number, cooldownUntil: number): void {
    this.db
      .prepare(
        `
        UPDATE memory_consolidation_jobs
        SET fail_count = ?, cooldown_until = ?
        WHERE scope_key = ?
      `,
      )
      .run(failCount, cooldownUntil, scopeKey);
  }

  listSnapshots(scopeKey: string, limit: number): MemoryConsolidationSnapshotRow[] {
    return this.db
      .prepare(
        `
        SELECT snapshot_id, scope_key, created_at, before_index_md, after_index_md,
               moved_topics_json, summary
        FROM memory_consolidation_snapshots
        WHERE scope_key = ?
        ORDER BY created_at DESC
        LIMIT ?
      `,
      )
      .all(scopeKey, limit) as MemoryConsolidationSnapshotRow[];
  }

  readSnapshotBeforeIndex(snapshotId: string, scopeKey: string): string | undefined {
    const row = this.db
      .prepare(
        `
        SELECT before_index_md FROM memory_consolidation_snapshots
        WHERE snapshot_id = ? AND scope_key = ?
        LIMIT 1
      `,
      )
      .get(snapshotId, scopeKey) as { before_index_md: string } | undefined;
    return row?.before_index_md;
  }
}

/**
 * Phase-2 Background Memory Consolidation (Phase 32 R5).
 *
 * Driven by a SQLite lease lock (`memory_consolidation_jobs`) so concurrent
 * session-end or idle triggers for the same `(tenant, scope, scopeId)` never
 * overlap. Protects concurrent human edits via optimistic `baseHash` matching,
 * filters revoked hashes, migrates verbose details to `topics/*.md`, and keeps
 * up to 10 rollbackable snapshots (`memory_consolidation_snapshots`).
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

import { LOCAL_DEFAULT_PRINCIPAL, type Principal } from '../auth/index.js';
import type { MemoryScopeKind } from '../storage/fde-types.js';
import { notifyCrossSessionMemoryMutation } from './injector.js';
import {
  MemoryBaseHashConflictError,
  MemoryStore,
  normalizeMemoryParagraphHash,
} from './store.js';

export const DEFAULT_CONSOLIDATION_LEASE_MS = 120_000;
export const DEFAULT_CONSOLIDATION_DIRTY_THRESHOLD = 5;
export const DEFAULT_CONSOLIDATION_USAGE_THRESHOLD = 0.8;
export const MAX_CONSOLIDATION_SNAPSHOTS = 10;

export interface TopicMigration {
  readonly topic: string;
  readonly content: string;
}

export interface ConsolidationPlan {
  readonly mergedIndexMd: string;
  readonly topicMigrations?: ReadonlyArray<TopicMigration>;
  readonly summary: string;
}

export type ConsolidationPlanner = (input: {
  readonly scope: MemoryScopeKind;
  readonly scopeId: string;
  readonly currentIndexMd: string;
  readonly existingTopics: readonly string[];
}) => Promise<ConsolidationPlan>;

export interface ConsolidationSnapshot {
  readonly snapshotId: string;
  readonly scopeKey: string;
  readonly createdAt: number;
  readonly beforeIndexMd: string;
  readonly afterIndexMd: string;
  readonly movedTopics: readonly string[];
  readonly summary: string;
}

export type ConsolidationRunResult =
  | { readonly status: 'skipped_lease_held' }
  | { readonly status: 'skipped_cooldown' }
  | { readonly status: 'skipped_not_needed' }
  | { readonly status: 'aborted_concurrent_human_edit' }
  | {
      readonly status: 'consolidated';
      readonly snapshot: ConsolidationSnapshot;
    };

function makeScopeKey(tenantId: string, scope: MemoryScopeKind, scopeId: string): string {
  return `${tenantId}:${scope}:${scopeId}`;
}

export class MemoryConsolidator {
  constructor(
    private readonly db: Database.Database,
    private readonly memoryStore: MemoryStore,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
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

  markDirty(tenantId: string, scope: MemoryScopeKind, scopeId: string, delta = 1): void {
    const key = makeScopeKey(tenantId, scope, scopeId);
    this.db
      .prepare(
        `
        INSERT INTO memory_consolidation_jobs (scope_key, dirty_count)
        VALUES (?, ?)
        ON CONFLICT(scope_key) DO UPDATE SET dirty_count = dirty_count + excluded.dirty_count
      `,
      )
      .run(key, Math.max(1, delta));
  }

  /** Atomically acquire a time-bounded SQLite lease for `scopeKey`. */
  acquireLease(
    scopeKey: string,
    ownerId: string,
    leaseDurationMs = DEFAULT_CONSOLIDATION_LEASE_MS,
  ): boolean {
    const now = this.nowMs();
    const expiresAt = now + leaseDurationMs;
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

  async consolidate(options: {
    readonly scope: MemoryScopeKind;
    readonly scopeId?: string;
    readonly principal?: Principal;
    readonly planner: ConsolidationPlanner;
    readonly force?: boolean;
    readonly ownerId?: string;
    readonly leaseDurationMs?: number;
  }): Promise<ConsolidationRunResult> {
    const principal = options.principal ?? LOCAL_DEFAULT_PRINCIPAL;
    const docBefore = await this.memoryStore.readDocument({
      scope: options.scope,
      scopeId: options.scopeId,
      principal,
    });
    const scopeKey = makeScopeKey(principal.tenantId, options.scope, docBefore.scopeId);
    const ownerId = options.ownerId ?? `worker-${randomUUID()}`;
    const now = this.nowMs();

    // Check cooldown and trigger threshold unless forced
    const jobRow = this.db
      .prepare(
        `SELECT dirty_count, cooldown_until FROM memory_consolidation_jobs WHERE scope_key = ?`,
      )
      .get(scopeKey) as { dirty_count: number; cooldown_until: number } | undefined;

    if (!options.force) {
      if (jobRow && jobRow.cooldown_until > now) {
        return { status: 'skipped_cooldown' };
      }
      const usageRatio = docBefore.bytesUsed / Math.max(1, docBefore.maxBytes);
      const dirtyCount = jobRow?.dirty_count ?? 0;
      if (
        dirtyCount < DEFAULT_CONSOLIDATION_DIRTY_THRESHOLD &&
        usageRatio < DEFAULT_CONSOLIDATION_USAGE_THRESHOLD
      ) {
        return { status: 'skipped_not_needed' };
      }
    }

    if (!this.acquireLease(scopeKey, ownerId, options.leaseDurationMs)) {
      return { status: 'skipped_lease_held' };
    }

    try {
      const plan = await options.planner({
        scope: options.scope,
        scopeId: docBefore.scopeId,
        currentIndexMd: docBefore.contentMarkdown,
        existingTopics: docBefore.topics,
      });

      // Strip any line whose normalized hash is in the revoked tombstone set
      const revokedSet = new Set(docBefore.revokedHashes);
      const filteredIndexMd = plan.mergedIndexMd
        .split('\n')
        .filter((line) => {
          const trimmed = line.trim();
          if (!trimmed) return true;
          return !revokedSet.has(normalizeMemoryParagraphHash(trimmed));
        })
        .join('\n')
        .trim();
      const finalIndexMd = filteredIndexMd ? `${filteredIndexMd}\n` : '';

      // Write migrated topics first
      const movedTopics: string[] = [];
      for (const mig of plan.topicMigrations ?? []) {
        if (!mig.topic.trim() || !mig.content.trim()) continue;
        await this.memoryStore.writeTopic({
          scope: options.scope,
          scopeId: docBefore.scopeId,
          principal,
          topicName: mig.topic.trim(),
          contentMarkdown: mig.content,
        });
        movedTopics.push(mig.topic.trim());
      }

      // Optimistic baseHash check protects concurrent human edits
      try {
        await this.memoryStore.writeDocument({
          scope: options.scope,
          scopeId: docBefore.scopeId,
          principal,
          contentMarkdown: finalIndexMd,
          baseHash: docBefore.contentSha256,
        });
      } catch (err) {
        if (err instanceof MemoryBaseHashConflictError) {
          return { status: 'aborted_concurrent_human_edit' };
        }
        throw err;
      }

      const snapshot: ConsolidationSnapshot = {
        snapshotId: `snap_${randomUUID().slice(0, 12)}`,
        scopeKey,
        createdAt: this.nowMs(),
        beforeIndexMd: docBefore.contentMarkdown,
        afterIndexMd: finalIndexMd,
        movedTopics,
        summary: plan.summary || 'Consolidated memory entries.',
      };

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
          JSON.stringify(snapshot.movedTopics),
          snapshot.summary,
        );

      // Retain only the newest MAX_CONSOLIDATION_SNAPSHOTS snapshots per scope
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
        .run(scopeKey, scopeKey, MAX_CONSOLIDATION_SNAPSHOTS);

      this.db
        .prepare(
          `
          UPDATE memory_consolidation_jobs
          SET dirty_count = 0, last_run_at = ?, fail_count = 0, cooldown_until = 0
          WHERE scope_key = ?
        `,
        )
        .run(this.nowMs(), scopeKey);

      notifyCrossSessionMemoryMutation({
        scope: options.scope,
        scopeId: docBefore.scopeId,
        nextMarkdown: finalIndexMd,
      });

      return { status: 'consolidated', snapshot };
    } catch (err) {
      const fails = (
        this.db
          .prepare(`SELECT fail_count FROM memory_consolidation_jobs WHERE scope_key = ?`)
          .get(scopeKey) as { fail_count: number } | undefined
      )?.fail_count ?? 0;
      const nextFails = fails + 1;
      const backoffMs = Math.min(900_000, 60_000 * 3 ** (nextFails - 1));
      this.db
        .prepare(
          `
          UPDATE memory_consolidation_jobs
          SET fail_count = ?, cooldown_until = ?
          WHERE scope_key = ?
        `,
        )
        .run(nextFails, this.nowMs() + backoffMs, scopeKey);
      throw err;
    } finally {
      this.releaseLease(scopeKey, ownerId);
    }
  }

  listSnapshots(options: {
    readonly scope: MemoryScopeKind;
    readonly scopeId: string;
    readonly principal?: Principal;
  }): ConsolidationSnapshot[] {
    const principal = options.principal ?? LOCAL_DEFAULT_PRINCIPAL;
    const scopeKey = makeScopeKey(principal.tenantId, options.scope, options.scopeId);
    const rows = this.db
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
      .all(scopeKey, MAX_CONSOLIDATION_SNAPSHOTS) as Array<{
      snapshot_id: string;
      scope_key: string;
      created_at: number;
      before_index_md: string;
      after_index_md: string;
      moved_topics_json: string;
      summary: string;
    }>;
    return rows.map((r) => ({
      snapshotId: r.snapshot_id,
      scopeKey: r.scope_key,
      createdAt: r.created_at,
      beforeIndexMd: r.before_index_md,
      afterIndexMd: r.after_index_md,
      movedTopics: JSON.parse(r.moved_topics_json) as string[],
      summary: r.summary,
    }));
  }

  async rollbackSnapshot(options: {
    readonly snapshotId: string;
    readonly scope: MemoryScopeKind;
    readonly scopeId: string;
    readonly principal?: Principal;
  }): Promise<{ readonly restored: boolean; readonly contentMarkdown?: string }> {
    const principal = options.principal ?? LOCAL_DEFAULT_PRINCIPAL;
    const scopeKey = makeScopeKey(principal.tenantId, options.scope, options.scopeId);
    const row = this.db
      .prepare(
        `
        SELECT before_index_md FROM memory_consolidation_snapshots
        WHERE snapshot_id = ? AND scope_key = ?
        LIMIT 1
      `,
      )
      .get(options.snapshotId, scopeKey) as { before_index_md: string } | undefined;
    if (!row) {
      return { restored: false };
    }
    await this.memoryStore.writeDocument({
      scope: options.scope,
      scopeId: options.scopeId,
      principal,
      contentMarkdown: row.before_index_md,
    });
    notifyCrossSessionMemoryMutation({
      scope: options.scope,
      scopeId: options.scopeId,
      nextMarkdown: row.before_index_md,
    });
    return { restored: true, contentMarkdown: row.before_index_md };
  }
}

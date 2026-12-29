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

import { LOCAL_DEFAULT_PRINCIPAL, type Principal } from '../auth/index.js';
import type { MemoryScopeKind } from '../storage/fde-types.js';
import type { MemoryConsolidationSql } from '../storage/memory-consolidation.js';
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
    private readonly jobs: MemoryConsolidationSql,
    private readonly memoryStore: MemoryStore,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  markDirty(tenantId: string, scope: MemoryScopeKind, scopeId: string, delta = 1): void {
    this.jobs.markDirty(makeScopeKey(tenantId, scope, scopeId), delta);
  }

  /** Atomically acquire a time-bounded SQLite lease for `scopeKey`. */
  acquireLease(
    scopeKey: string,
    ownerId: string,
    leaseDurationMs = DEFAULT_CONSOLIDATION_LEASE_MS,
  ): boolean {
    const now = this.nowMs();
    const expiresAt = now + leaseDurationMs;
    return this.jobs.acquireLease(scopeKey, ownerId, expiresAt, now);
  }

  releaseLease(scopeKey: string, ownerId: string): void {
    this.jobs.releaseLease(scopeKey, ownerId);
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
    const jobRow = this.jobs.getJob(scopeKey);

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

      this.jobs.insertSnapshot({
        snapshotId: snapshot.snapshotId,
        scopeKey: snapshot.scopeKey,
        createdAt: snapshot.createdAt,
        beforeIndexMd: snapshot.beforeIndexMd,
        afterIndexMd: snapshot.afterIndexMd,
        movedTopicsJson: JSON.stringify(snapshot.movedTopics),
        summary: snapshot.summary,
      });

      // Retain only the newest MAX_CONSOLIDATION_SNAPSHOTS snapshots per scope
      this.jobs.pruneSnapshots(scopeKey, MAX_CONSOLIDATION_SNAPSHOTS);

      this.jobs.markSucceeded(scopeKey, this.nowMs());

      notifyCrossSessionMemoryMutation({
        scope: options.scope,
        scopeId: docBefore.scopeId,
        nextMarkdown: finalIndexMd,
      });

      return { status: 'consolidated', snapshot };
    } catch (err) {
      const fails = this.jobs.getFailCount(scopeKey);
      const nextFails = fails + 1;
      const backoffMs = Math.min(900_000, 60_000 * 3 ** (nextFails - 1));
      this.jobs.markFailed(scopeKey, nextFails, this.nowMs() + backoffMs);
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
    const rows = this.jobs.listSnapshots(scopeKey, MAX_CONSOLIDATION_SNAPSHOTS);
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
    const beforeIndexMd = this.jobs.readSnapshotBeforeIndex(options.snapshotId, scopeKey);
    if (beforeIndexMd === undefined) {
      return { restored: false };
    }
    await this.memoryStore.writeDocument({
      scope: options.scope,
      scopeId: options.scopeId,
      principal,
      contentMarkdown: beforeIndexMd,
    });
    notifyCrossSessionMemoryMutation({
      scope: options.scope,
      scopeId: options.scopeId,
      nextMarkdown: beforeIndexMd,
    });
    return { restored: true, contentMarkdown: beforeIndexMd };
  }
}

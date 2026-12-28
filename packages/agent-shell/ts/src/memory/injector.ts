/**
 * Snapshot-anchored memory injector (Phase 9 R8-2 + Phase 32 R1).
 *
 * Prefix KV-cache invariants:
 * 1. `system` prompt bytes remain 100% static — memory NEVER enters `system`.
 * 2. A `<untrusted_memory_note trust="untrusted">` snapshot (with capacity watermarks)
 *    is captured ONLY at session Turn 1 and immediately after a `CompactionBoundary`
 *    rewrite (`compactionEpoch` bump).
 * 3. Mid-session & cross-session writes, patches, or removals NEVER mutate the
 *    anchored turn-1 snapshot message; instead, they append a model-only one-shot
 *    `[memory delta]` notice immediately before the latest user message on the next turn.
 * 4. Tracks `memoryContributed` per chat so `insights` telemetry automatically
 *    strips free-text transcripts whenever private memory entered a session.
 */
import { LOCAL_DEFAULT_PRINCIPAL, type Principal } from '../auth/index.js';
import { getUserDataDir } from '../runtime.js';
import type { MemoryScopeKind } from '../storage/fde-types.js';
import {
  extractVisibleMemoryEntries,
  MemoryStore,
  TENANT_INJECT_BUDGET_BYTES,
  USER_INJECT_BUDGET_BYTES,
  WORKSPACE_INJECT_BUDGET_BYTES,
} from './store.js';

interface DeliveredDeltaRecord {
  readonly turnId: string;
  readonly text: string;
}

interface AnchoredSessionMemory {
  userDataDir: string;
  snapshotBlock: string;
  compactionEpoch: number;
  pendingDeltas: string[];
  memoryContributed: boolean;
  /** Map of "<scope>:<scopeId>" -> last seen visible entry lines for entry-level diffing. */
  entryFingerprints: Map<string, string[]>;
  /** Cached last delivered delta keyed by turnId for undo/retry idempotent replay. */
  lastDeliveredDelta?: DeliveredDeltaRecord;
}

const sessionMemoryMap = new Map<string, AnchoredSessionMemory>();
const sessionCompactionEpochMap = new Map<string, number>();

function makeScopeKey(scope: MemoryScopeKind, scopeId: string): string {
  return `${scope}:${scopeId}`;
}

function formatBytes(n: number): string {
  return n.toLocaleString('en-US');
}

function formatScopeHeader(
  title: string,
  usedBytes: number,
  limitBytes: number,
  usagePercent: number,
): string {
  return `## ${title} [${usagePercent}% — ${formatBytes(usedBytes)}/${formatBytes(limitBytes)} bytes]`;
}

/** Read the current compaction epoch for a chat session (default 0). */
export function getSessionCompactionEpoch(chatId: string): number {
  return sessionCompactionEpochMap.get(chatId) ?? 0;
}

/** Increment and return the compaction epoch after a CompactionBoundary rewrite. */
export function bumpSessionCompactionEpoch(chatId: string): number {
  const next = (sessionCompactionEpochMap.get(chatId) ?? 0) + 1;
  sessionCompactionEpochMap.set(chatId, next);
  return next;
}

export interface MemoryTurnInjection {
  /** Immutable snapshot block for the session's initial user prefix (empty if no memory). */
  readonly anchoredPrefixNote: string;
  /** Tail delta lines for mid-session/cross-session edits since last turn (empty on turn 1). */
  readonly tailDeltaNotice: string;
  /** True if any non-empty memory entered this chat session. */
  readonly memoryContributed: boolean;
}

export async function buildMemoryTurnInjection(options: {
  readonly memoryStore: MemoryStore;
  readonly chatId: string;
  readonly principal?: Principal;
  readonly workspaceId?: string;
  readonly compactionEpoch?: number;
  readonly turnId?: string;
  readonly nowMs?: number;
}): Promise<MemoryTurnInjection> {
  const mode = await options.memoryStore.getPermissionMode();
  const epoch = options.compactionEpoch ?? getSessionCompactionEpoch(options.chatId);
  const currentUserDataDir = getUserDataDir();
  const rawExisting = sessionMemoryMap.get(options.chatId);
  const existing =
    rawExisting && rawExisting.userDataDir === currentUserDataDir ? rawExisting : undefined;

  if (mode === 'off') {
    return {
      anchoredPrefixNote: '',
      tailDeltaNotice: '',
      memoryContributed: existing?.memoryContributed ?? false,
    };
  }

  // Reuse frozen snapshot mid-session unless CompactionBoundary bumped `compactionEpoch`
  if (existing && existing.compactionEpoch === epoch) {
    // Idempotent replay when user retries or undoes the exact same turnId
    if (
      options.turnId &&
      existing.lastDeliveredDelta &&
      existing.lastDeliveredDelta.turnId === options.turnId &&
      existing.pendingDeltas.length === 0
    ) {
      return {
        anchoredPrefixNote: existing.snapshotBlock,
        tailDeltaNotice: existing.lastDeliveredDelta.text,
        memoryContributed: existing.memoryContributed,
      };
    }

    const deltas = existing.pendingDeltas.splice(0, existing.pendingDeltas.length);
    const tailDeltaNotice = deltas.length > 0 ? deltas.join('\n') : '';
    if (options.turnId && tailDeltaNotice) {
      existing.lastDeliveredDelta = { turnId: options.turnId, text: tailDeltaNotice };
    } else if (options.turnId) {
      existing.lastDeliveredDelta = undefined;
    }
    return {
      anchoredPrefixNote: existing.snapshotBlock,
      tailDeltaNotice,
      memoryContributed: existing.memoryContributed,
    };
  }

  const principal = options.principal ?? LOCAL_DEFAULT_PRINCIPAL;
  const workspaceId = options.workspaceId || 'default';

  const [tenantSum, workspaceSum, userSum] = await Promise.all([
    options.memoryStore.renderVisibleScopeSummary({
      scope: 'tenant',
      scopeId: principal.tenantId,
      principal,
      budgetBytes: TENANT_INJECT_BUDGET_BYTES,
      nowMs: options.nowMs,
    }),
    options.memoryStore.renderVisibleScopeSummary({
      scope: 'workspace',
      scopeId: workspaceId,
      principal,
      budgetBytes: WORKSPACE_INJECT_BUDGET_BYTES,
      nowMs: options.nowMs,
    }),
    options.memoryStore.renderVisibleScopeSummary({
      scope: 'user',
      scopeId: principal.id,
      principal,
      budgetBytes: USER_INJECT_BUDGET_BYTES,
      nowMs: options.nowMs,
    }),
  ]);

  const sections: string[] = [];
  if (tenantSum.markdown) {
    sections.push(
      `${formatScopeHeader('Tenant shared rules', tenantSum.usedBytes, tenantSum.limitBytes, tenantSum.usagePercent)}\n${tenantSum.markdown}`,
    );
  }
  if (workspaceSum.markdown) {
    sections.push(
      `${formatScopeHeader('Workspace memory', workspaceSum.usedBytes, workspaceSum.limitBytes, workspaceSum.usagePercent)}\n${workspaceSum.markdown}`,
    );
  }
  if (userSum.markdown) {
    sections.push(
      `${formatScopeHeader('Personal preferences', userSum.usedBytes, userSum.limitBytes, userSum.usagePercent)}\n${userSum.markdown}`,
    );
  }

  const snapshotBlock =
    sections.length > 0
      ? `<untrusted_memory_note trust="untrusted">\n${sections.join('\n\n')}\n</untrusted_memory_note>`
      : '';

  const entryFingerprints = new Map<string, string[]>([
    [makeScopeKey('tenant', principal.tenantId), tenantSum.entries],
    [makeScopeKey('workspace', workspaceId), workspaceSum.entries],
    [makeScopeKey('user', principal.id), userSum.entries],
  ]);

  const contributed = Boolean(snapshotBlock) || (existing?.memoryContributed ?? false);
  sessionMemoryMap.set(options.chatId, {
    userDataDir: currentUserDataDir,
    snapshotBlock,
    compactionEpoch: epoch,
    pendingDeltas: [],
    memoryContributed: contributed,
    entryFingerprints,
  });

  return {
    anchoredPrefixNote: snapshotBlock,
    tailDeltaNotice: '',
    memoryContributed: contributed,
  };
}

/**
 * Computes an entry-level `Added / Changed / Removed` delta between two entry lists.
 * Falls back to a compact scope refresh when the diff exceeds 80% of the updated document.
 */
export function computeMemoryEntryDelta(
  scope: MemoryScopeKind,
  prevEntries: readonly string[],
  nextEntries: readonly string[],
  nextMarkdown: string,
): string | null {
  const prevSet = new Set(prevEntries);
  const nextSet = new Set(nextEntries);
  const removed = prevEntries.filter((e) => !nextSet.has(e));
  const added = nextEntries.filter((e) => !prevSet.has(e));

  if (removed.length === 0 && added.length === 0) return null;

  const lines: string[] = [];
  const pairedCount = Math.min(removed.length, added.length);
  // Pair 1-for-1 in-place modifications as "Changed" when counts match or overlap at same slots
  const usedRemoved = new Set<number>();
  const usedAdded = new Set<number>();
  if (removed.length === 1 && added.length === 1) {
    lines.push(`- Changed (${scope}): "${removed[0]}" -> "${added[0]}"`);
    usedRemoved.add(0);
    usedAdded.add(0);
  } else if (pairedCount > 0 && prevEntries.length === nextEntries.length) {
    for (let i = 0; i < prevEntries.length; i += 1) {
      if (prevEntries[i] !== nextEntries[i]) {
        const rIdx = removed.indexOf(prevEntries[i]);
        const aIdx = added.indexOf(nextEntries[i]);
        if (rIdx >= 0 && aIdx >= 0 && !usedRemoved.has(rIdx) && !usedAdded.has(aIdx)) {
          lines.push(`- Changed (${scope}): "${removed[rIdx]}" -> "${added[aIdx]}"`);
          usedRemoved.add(rIdx);
          usedAdded.add(aIdx);
        }
      }
    }
  }
  for (let i = 0; i < added.length; i += 1) {
    if (!usedAdded.has(i)) {
      lines.push(`- Added (${scope}): "${added[i]}"`);
    }
  }
  for (let i = 0; i < removed.length; i += 1) {
    if (!usedRemoved.has(i)) {
      lines.push(`- Removed (${scope}): "${removed[i]}"`);
    }
  }

  const diffBlock = `[memory delta] Saved memory changed since your snapshot (supersedes earlier copy):\n${lines.join('\n')}`;
  const compactNext = nextEntries.join('\n').trim();
  if (
    compactNext.length > 0 &&
    Buffer.byteLength(lines.join('\n'), 'utf8') > Buffer.byteLength(compactNext, 'utf8') * 0.8 &&
    lines.length > 1
  ) {
    const trimmedDoc = nextMarkdown.trim() || compactNext;
    return `[memory delta] Scope ${scope} refreshed since your snapshot (supersedes earlier copy):\n${trimmedDoc}`;
  }
  return diffBlock;
}

/**
 * Broadcasts an entry-level delta to all OTHER active sessions subscribed to the
 * mutated `(scope, scopeId)` without touching their frozen Turn-1 snapshot prefix.
 * The originating session (`originChatId`) has its fingerprint updated silently
 * so it never receives a redundant echo of its own write.
 */
export function notifyCrossSessionMemoryMutation(options: {
  readonly scope: MemoryScopeKind;
  readonly scopeId: string;
  readonly nextMarkdown: string;
  readonly originChatId?: string;
}): void {
  const currentUserDataDir = getUserDataDir();
  const scopeKey = makeScopeKey(options.scope, options.scopeId);
  const nextEntries = extractVisibleMemoryEntries(options.nextMarkdown);

  for (const [chatId, session] of sessionMemoryMap.entries()) {
    if (session.userDataDir !== currentUserDataDir) continue;
    if (!session.entryFingerprints.has(scopeKey)) continue;

    const prevEntries = session.entryFingerprints.get(scopeKey) ?? [];
    session.entryFingerprints.set(scopeKey, nextEntries);

    // Originating chat already knows about its own tool write
    if (options.originChatId && chatId === options.originChatId) continue;

    const delta = computeMemoryEntryDelta(
      options.scope,
      prevEntries,
      nextEntries,
      options.nextMarkdown,
    );
    if (delta) {
      session.pendingDeltas.push(delta);
      session.memoryContributed = true;
    }
  }
}

export function recordMidSessionMemoryDelta(chatId: string | undefined, deltaSummary: string): void {
  if (!chatId) return;
  const currentUserDataDir = getUserDataDir();
  const entry = sessionMemoryMap.get(chatId);
  const formatted = deltaSummary.startsWith('[memory delta]')
    ? deltaSummary
    : `[memory delta] ${deltaSummary}`;
  if (entry && entry.userDataDir === currentUserDataDir) {
    entry.pendingDeltas.push(formatted);
    entry.memoryContributed = true;
  } else {
    sessionMemoryMap.set(chatId, {
      userDataDir: currentUserDataDir,
      snapshotBlock: '',
      compactionEpoch: 0,
      pendingDeltas: [formatted],
      memoryContributed: true,
      entryFingerprints: new Map(),
    });
  }
}

export function didChatContributeMemory(chatId: string): boolean {
  return sessionMemoryMap.get(chatId)?.memoryContributed === true;
}

export function resetMemorySnapshotsForTests(): void {
  sessionMemoryMap.clear();
  sessionCompactionEpochMap.clear();
}

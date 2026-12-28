import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { SqliteScopedStore } from '../../src/storage/index.js';
import {
  MAX_MEMORY_INDEX_BYTES,
  MemoryStore,
} from '../../src/memory/store.js';
import {
  buildMemoryTurnInjection,
  resetMemorySnapshotsForTests,
} from '../../src/memory/injector.js';
import {
  executeMemoryTool,
  MEMORY_PATCH_TOOL_NAME,
  MEMORY_REMOVE_TOOL_NAME,
} from '../../src/memory/tools.js';

describe('Phase 32 R1: Precision Memory Editing, Capacity Watermarks & Entry-Level Cross-Session Delta', () => {
  let tempDir: string;
  let prevUserDataDir: string | undefined;
  let db: Database.Database;
  let store: SqliteScopedStore;
  let memoryStore: MemoryStore;

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'steerable-p32-r1-'));
    prevUserDataDir = process.env.DEEPPATH_USER_DATA_DIR;
    process.env.DEEPPATH_USER_DATA_DIR = tempDir;
    resetMemorySnapshotsForTests();
    db = new Database(path.join(tempDir, 'host.sqlite'));
    db.pragma('foreign_keys = ON');
    store = new SqliteScopedStore(db, { tenantId: 'tenant-acme', userId: 'alice' });
    await store.initialize();
    memoryStore = new MemoryStore(store);
    await memoryStore.setPermissionMode('auto');
  });

  afterEach(() => {
    db.close();
    if (prevUserDataDir === undefined) {
      delete process.env.DEEPPATH_USER_DATA_DIR;
    } else {
      process.env.DEEPPATH_USER_DATA_DIR = prevUserDataDir;
    }
    rmSync(tempDir, { recursive: true, force: true });
    resetMemorySnapshotsForTests();
  });

  it('T-R1-01 & T-R1-02: memory_patch edits unique substring in place and rejects 0 or ambiguous matches with effect=none', async () => {
    await memoryStore.writeDocument({
      scope: 'workspace',
      scopeId: 'ws-alpha',
      contentMarkdown: [
        '- Staging server runs on port 8080 and uses PostgreSQL 16',
        '- Always run vitest before pushing',
        '- Deploy target: staging-east (port 8080)',
      ].join('\n'),
    });

    // Ambiguous match ("port 8080" appears twice)
    const ambig = (await executeMemoryTool(
      MEMORY_PATCH_TOOL_NAME,
      { scope: 'workspace', old_text: 'port 8080', content: 'port 9090' },
      { store, chatId: 'chat-a', workspaceId: 'ws-alpha' },
    )) as Record<string, unknown>;
    expect(ambig.success).toBe(false);
    expect(ambig.code).toBe('MEMORY_PATCH_AMBIGUOUS');
    expect(ambig.matchCount).toBe(2);
    expect(ambig.effect).toBe('none');

    // Missing match
    const missing = (await executeMemoryTool(
      MEMORY_PATCH_TOOL_NAME,
      { scope: 'workspace', old_text: 'nonexistent phrase', content: 'x' },
      { store, chatId: 'chat-a', workspaceId: 'ws-alpha' },
    )) as Record<string, unknown>;
    expect(missing.success).toBe(false);
    expect(missing.code).toBe('MEMORY_PATCH_NOT_FOUND');
    expect(missing.effect).toBe('none');

    // Unique substring patch preserves sibling facts in the same entry
    const ok = (await executeMemoryTool(
      MEMORY_PATCH_TOOL_NAME,
      {
        scope: 'workspace',
        old_text: 'Staging server runs on port 8080',
        content: 'Staging server runs on port 9090',
      },
      { store, chatId: 'chat-a', workspaceId: 'ws-alpha' },
    )) as Record<string, unknown>;
    expect(ok.success).toBe(true);
    const doc = await memoryStore.readDocument({ scope: 'workspace', scopeId: 'ws-alpha' });
    expect(doc.contentMarkdown).toContain(
      '- Staging server runs on port 9090 and uses PostgreSQL 16',
    );
    expect(doc.contentMarkdown).toContain('- Always run vitest before pushing');
  });

  it('T-R1-03: memory_patch rejects capacity overflow with MEMORY_CONSOLIDATION_REQUIRED and overflowBytes', async () => {
    await memoryStore.writeDocument({
      scope: 'workspace',
      scopeId: 'ws-cap',
      contentMarkdown: '- Base rule',
    });

    const oversized = 'A'.repeat(MAX_MEMORY_INDEX_BYTES + 256);
    const res = (await executeMemoryTool(
      MEMORY_PATCH_TOOL_NAME,
      { scope: 'workspace', old_text: '- Base rule', content: oversized },
      { store, chatId: 'chat-cap', workspaceId: 'ws-cap' },
    )) as Record<string, unknown>;

    expect(res.success).toBe(false);
    expect(res.code).toBe('MEMORY_CONSOLIDATION_REQUIRED');
    expect(res.effect).toBe('none');
    expect(typeof res.overflowBytes).toBe('number');
    expect(res.overflowBytes as number).toBeGreaterThanOrEqual(256);

    const doc = await memoryStore.readDocument({ scope: 'workspace', scopeId: 'ws-cap' });
    expect(doc.contentMarkdown).toBe('- Base rule');
  });

  it('T-R1-04: memory_remove deletes entry and records revoked hash to block auto-revival', async () => {
    const rule = '- Prefer yarn over pnpm';
    await memoryStore.writeDocument({
      scope: 'user',
      contentMarkdown: `${rule}\n- Keep PR descriptions concise\n`,
    });

    const removed = (await executeMemoryTool(
      MEMORY_REMOVE_TOOL_NAME,
      { scope: 'user', old_text: rule },
      { store, chatId: 'chat-rm' },
    )) as Record<string, unknown>;
    expect(removed.success).toBe(true);
    expect(typeof removed.revokedHash).toBe('string');

    const doc = await memoryStore.readDocument({ scope: 'user' });
    expect(doc.contentMarkdown).not.toContain('Prefer yarn');
    expect(doc.contentMarkdown).toContain('Keep PR descriptions concise');
    expect(doc.revokedHashes).toContain(removed.revokedHash);

    // Attempting to re-propose the exact removed rule is blocked by revoked_hash tombstone
    const reproposed = await memoryStore.proposeRefinement({
      scope: 'user',
      content: rule,
      evidence: { chatId: 'chat-rm', turnId: 'turn-2' },
    });
    expect(reproposed.accepted).toBe(false);
    if (!reproposed.accepted) {
      expect(reproposed.reason).toBe('user_revoked');
    }
  });

  it('T-R1-05 & T-R1-06: renders capacity watermarks in snapshot header and delivers one-shot cross-session entry-level delta without mutating prefix', async () => {
    await memoryStore.writeDocument({
      scope: 'workspace',
      scopeId: 'ws-sync',
      contentMarkdown: '- Staging uses port 8080\n- Use vitest for TS tests\n',
    });

    // Both chat-A and chat-B capture Turn-1 frozen snapshots
    const turn1A = await buildMemoryTurnInjection({
      memoryStore,
      chatId: 'chat-A',
      workspaceId: 'ws-sync',
      turnId: 'a-1',
    });
    const turn1B = await buildMemoryTurnInjection({
      memoryStore,
      chatId: 'chat-B',
      workspaceId: 'ws-sync',
      turnId: 'b-1',
    });

    // T-R1-05: watermark present in header
    expect(turn1A.anchoredPrefixNote).toMatch(/## Workspace memory \[\d+% — [\d,]+\/16,384 bytes\]/);
    expect(turn1A.tailDeltaNotice).toBe('');

    // chat-B patches workspace memory
    await executeMemoryTool(
      MEMORY_PATCH_TOOL_NAME,
      {
        scope: 'workspace',
        old_text: 'Staging uses port 8080',
        content: 'Staging uses port 9090',
      },
      { store, chatId: 'chat-B', workspaceId: 'ws-sync' },
    );

    // chat-B does NOT get a redundant delta for its own write
    const turn2B = await buildMemoryTurnInjection({
      memoryStore,
      chatId: 'chat-B',
      workspaceId: 'ws-sync',
      turnId: 'b-2',
    });
    expect(turn2B.anchoredPrefixNote).toBe(turn1B.anchoredPrefixNote);
    expect(turn2B.tailDeltaNotice).toBe('');

    // chat-A keeps exact same anchoredPrefixNote (Prompt Cache intact) and receives entry-level delta
    const turn2A = await buildMemoryTurnInjection({
      memoryStore,
      chatId: 'chat-A',
      workspaceId: 'ws-sync',
      turnId: 'a-2',
    });
    expect(turn2A.anchoredPrefixNote).toBe(turn1A.anchoredPrefixNote);
    expect(turn2A.tailDeltaNotice).toContain('[memory delta]');
    expect(turn2A.tailDeltaNotice).toContain(
      '- Changed (workspace): "- Staging uses port 8080" -> "- Staging uses port 9090"',
    );

    // Next turn on chat-A does not re-send already delivered delta
    const turn3A = await buildMemoryTurnInjection({
      memoryStore,
      chatId: 'chat-A',
      workspaceId: 'ws-sync',
      turnId: 'a-3',
    });
    expect(turn3A.tailDeltaNotice).toBe('');
  });

  it('T-R1-07: replays delivered delta idempotently on same turnId retry and falls back to full refresh on >80% rewrite', async () => {
    await memoryStore.writeDocument({
      scope: 'workspace',
      scopeId: 'ws-replay',
      contentMarkdown: '- Rule one\n- Rule two\n',
    });

    await buildMemoryTurnInjection({
      memoryStore,
      chatId: 'chat-R',
      workspaceId: 'ws-replay',
      turnId: 'r-1',
    });

    // External session rewrites the entire document (>80% changed)
    await executeMemoryTool(
      MEMORY_PATCH_TOOL_NAME,
      {
        scope: 'workspace',
        old_text: '- Rule one\n- Rule two',
        content: '- New alpha\n- New beta\n- New gamma',
      },
      { store, chatId: 'chat-other', workspaceId: 'ws-replay' },
    );

    const turn2 = await buildMemoryTurnInjection({
      memoryStore,
      chatId: 'chat-R',
      workspaceId: 'ws-replay',
      turnId: 'r-2',
    });
    expect(turn2.tailDeltaNotice).toContain('refreshed since your snapshot');
    expect(turn2.tailDeltaNotice).toContain('- New gamma');

    // Retrying exact same turnId replays the same delta notice
    const turn2Retry = await buildMemoryTurnInjection({
      memoryStore,
      chatId: 'chat-R',
      workspaceId: 'ws-replay',
      turnId: 'r-2',
    });
    expect(turn2Retry.tailDeltaNotice).toBe(turn2.tailDeltaNotice);
  });

  it('T-R1-08: blocks subagent/fork writes and memory_permission_mode=off', async () => {
    const subRes = (await executeMemoryTool(
      MEMORY_PATCH_TOOL_NAME,
      { scope: 'user', old_text: 'a', content: 'b' },
      { store, chatId: 'chat-sub', isSubagent: true },
    )) as Record<string, unknown>;
    expect(subRes.success).toBe(false);
    expect(subRes.error).toBe('subagent_memory_write_forbidden');
    expect(subRes.effect).toBe('none');

    const forkRes = (await executeMemoryTool(
      MEMORY_REMOVE_TOOL_NAME,
      { scope: 'user', old_text: 'a' },
      { store, chatId: 'chat-fork', isFork: true },
    )) as Record<string, unknown>;
    expect(forkRes.success).toBe(false);
    expect(forkRes.error).toBe('subagent_memory_write_forbidden');

    await memoryStore.setPermissionMode('off');
    const offRes = (await executeMemoryTool(
      MEMORY_PATCH_TOOL_NAME,
      { scope: 'user', old_text: 'a', content: 'b' },
      { store, chatId: 'chat-off' },
    )) as Record<string, unknown>;
    expect(offRes.success).toBe(false);
    expect(offRes.error).toBe('memory_disabled');
  });
});

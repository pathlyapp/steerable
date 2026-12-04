/**
 * LocalStore 用量事件（usage_events）与 harness trace 集成测试。
 *
 * 覆盖：recordUsageEvent 的 token 归一（负数夹 0、小数取整）、
 * getUsageSummary 的分桶聚合 / null 成本桶 / 时间窗口 / 排序，
 * 以及 saveTrace / getTrace / listTracesByChat 的往返与隔离。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCAL_SCOPE } from '../../src/storage/driver.js';

import {
  cleanupTestStores,
  createTestStore,
  loadStorageModule,
} from './local-store-testkit.js';

await loadStorageModule();

afterEach(() => {
  cleanupTestStores();
});

describe('LocalStore / 用量事件聚合', () => {
  it('空表返回全零总计与空分桶', async () => {
    const { store, db } = await createTestStore();
    expect(await store.getUsageSummary()).toEqual({
      sinceDays: 30,
      byModel: [],
      byConnection: [],
      totals: {
        turns: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cachedPromptTokens: 0,
        costUsd: 0,
        partialTurns: 0,
      },
    });
  });

  it('同 model+provider 聚合成一桶，按 totalTokens 降序排列', async () => {
    const { store, db } = await createTestStore();
    const chat = await store.createChat('x');
    await store.recordUsageEvent({
      chatId: chat.id,
      kind: 'chat',
      provider: 'deepseek',
      model: 'deepseek-chat',
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
      costUsd: 0.001,
    });
    await store.recordUsageEvent({
      chatId: chat.id,
      kind: 'chat',
      provider: 'deepseek',
      model: 'deepseek-chat',
      promptTokens: 1,
      completionTokens: 2,
      totalTokens: 3,
      cachedPromptTokens: 5,
      costUsd: 0.002,
    });
    await store.recordUsageEvent({
      kind: 'title',
      provider: 'ollama',
      model: 'local-model',
      promptTokens: 100,
      completionTokens: 0,
      totalTokens: 100,
    });

    const summary = await store.getUsageSummary(7);
    expect(summary.sinceDays).toBe(7);
    // total_tokens 100 的 local-model 桶排前。
    expect(summary.byModel.map((b) => b.model)).toEqual(['local-model', 'deepseek-chat']);
    const ds = summary.byModel[1];
    expect(ds).toMatchObject({
      provider: 'deepseek',
      turns: 2,
      promptTokens: 11,
      completionTokens: 22,
      totalTokens: 33,
      cachedPromptTokens: 5,
    });
    expect(ds.costUsd).toBeCloseTo(0.003);
    // 无单价桶：costUsd 为 null（面板渲染 "—"），token 照常计入。
    expect(summary.byModel[0].costUsd).toBeNull();
    // 总计：token 全计，成本只累加有单价的桶。
    expect(summary.totals).toMatchObject({
      turns: 3,
      promptTokens: 111,
      completionTokens: 22,
      totalTokens: 133,
      cachedPromptTokens: 5,
    });
    expect(summary.totals.costUsd).toBeCloseTo(0.003);
  });

  it('model 缺省归到 (unknown) 桶；负 token 夹 0、小数取整', async () => {
    const { store, db } = await createTestStore();
    await store.recordUsageEvent({
      kind: 'chat',
      promptTokens: -5,
      completionTokens: 2.9,
      totalTokens: 3.5,
    });
    const summary = await store.getUsageSummary();
    expect(summary.byModel).toHaveLength(1);
    expect(summary.byModel[0]).toMatchObject({
      model: '(unknown)',
      provider: '',
      promptTokens: 0,
      completionTokens: 2,
      totalTokens: 3,
      cachedPromptTokens: 0,
      costUsd: null,
    });
  });

  it('sinceDays 窗口之外的事件不计入', async () => {    const { store, db } = await createTestStore();
    await store.recordUsageEvent({
      kind: 'chat',
      model: 'm',
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
    });
    // 把这条记录直接改到 40 天前（recordUsageEvent 总是写当前时间，
    // 窗口行为只能经底层列控制）。
    db
      .prepare(`UPDATE usage_events SET created_at = ?`)
      .run(new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString());

    expect((await store.getUsageSummary(30)).byModel).toEqual([]);
    expect((await store.getUsageSummary(60)).byModel).toHaveLength(1);
  });

  it('usageNote = partial 的行计入 partialTurns，但不改变 token 合计', async () => {
    // R5：外部引擎子代理不报 token，这一行只覆盖了部分花费。数字照常计入，
    // 但必须能数出「有几条不是完整账单」。
    const { store, db } = await createTestStore();
    await store.recordUsageEvent({
      kind: 'chat',
      model: 'deepseek-chat',
      provider: 'deepseek',
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      usageNote: 'partial',
    });
    await store.recordUsageEvent({
      kind: 'chat',
      model: 'deepseek-chat',
      provider: 'deepseek',
      promptTokens: 50,
      completionTokens: 10,
      totalTokens: 60,
    });

    const summary = await store.getUsageSummary();
    expect(summary.totals.partialTurns).toBe(1);
    expect(summary.totals.totalTokens).toBe(180);
  });
});

describe('LocalStore / harness traces', () => {
  it('saveTrace 往返：可空字段缺省 null，payload 以 JSON 字符串读回', async () => {
    const { store, db } = await createTestStore();
    const chat = await store.createChat('x');
    const trace = await store.saveTrace({
      id: 'trace-1',
      chatId: chat.id,
      startedAtMs: 1000,
      status: 'completed',
      payload: { turns: 2, tools: ['local_exec_shell'] },
    });
    expect(trace).toMatchObject({
      id: 'trace-1',
      chatId: chat.id,
      messageId: null,
      startedAtMs: 1000,
      durationMs: null,
      status: 'completed',
    });
    // HarnessTraceRecord.payload 是存储态的 JSON 字符串，不是解析后的对象。
    expect(JSON.parse(trace.payload)).toEqual({ turns: 2, tools: ['local_exec_shell'] });
    expect(await store.getTrace('trace-1')).toEqual(trace);
  });

  it('listTracesByChat 按 started_at_ms 新→旧，按 chat 隔离，limit clamp', async () => {
    const { store, db } = await createTestStore();
    const a = await store.createChat('a');
    const b = await store.createChat('b');
    for (let i = 1; i <= 3; i += 1) {
      await store.saveTrace({
        id: `t${i}`,
        chatId: a.id,
        messageId: `m${i}`,
        startedAtMs: i * 100,
        durationMs: 10,
        status: 'completed',
        payload: {},
      });
    }
    await store.saveTrace({ id: 'tb', chatId: b.id, startedAtMs: 999, status: 'failed', payload: {} });

    const listed = await store.listTracesByChat(a.id);
    expect(listed.map((t) => t.id)).toEqual(['t3', 't2', 't1']);
    expect(listed[0].messageId).toBe('m3');
    expect(listed[0].durationMs).toBe(10);
    expect((await store.listTracesByChat(a.id, 2)).map((t) => t.id)).toEqual(['t3', 't2']);
    expect(await store.listTracesByChat(a.id, Number.NaN)).toHaveLength(3);
    expect((await store.listTracesByChat(b.id)).map((t) => t.id)).toEqual(['tb']);
    expect(await store.listTracesByChat('ghost')).toEqual([]);
    expect(await store.getTrace('ghost')).toBeNull();
  });

  it('按连接维度聚合 usage_events.connection_id，区分当前连接、已删连接与历史空值（T-UNIT-R4-02）', async () => {
    const { store } = await createTestStore();
    await store.setLlmSettingsDocument({
      defaultConnectionId: 'conn_primary',
      connections: [
        {
          id: 'conn_primary',
          label: 'Primary DeepSeek',
          provider: 'openai-compat',
          model: 'deepseek-chat',
          enabled: true,
        },
        {
          id: 'conn_backup',
          label: 'Backup Ollama',
          provider: 'ollama',
          model: 'qwen3:8b',
          enabled: true,
        },
      ],
    });
    const chat = await store.createChat('usage-by-conn');
    await store.recordUsageEvent({
      chatId: chat.id,
      kind: 'chat',
      provider: 'openai-compat',
      model: 'deepseek-chat',
      connectionId: 'conn_primary',
      promptTokens: 300,
      completionTokens: 100,
      totalTokens: 400,
      cachedPromptTokens: 120,
      costUsd: 0.01,
    });
    await store.recordUsageEvent({
      chatId: chat.id,
      kind: 'chat',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      connectionId: 'conn_deleted',
      promptTokens: 150,
      completionTokens: 50,
      totalTokens: 200,
      costUsd: 0.02,
    });
    await store.recordUsageEvent({
      chatId: chat.id,
      kind: 'chat',
      provider: 'openai-compat',
      model: 'deepseek-chat',
      connectionId: null,
      promptTokens: 80,
      completionTokens: 20,
      totalTokens: 100,
      costUsd: null,
    });

    const summary = await store.getUsageSummary(30);
    expect(summary.totals.totalTokens).toBe(700);
    expect(summary.byConnection).toEqual([
      {
        connectionId: 'conn_primary',
        label: 'Primary DeepSeek',
        provider: 'openai-compat',
        deleted: false,
        turns: 1,
        promptTokens: 300,
        completionTokens: 100,
        totalTokens: 400,
        cachedPromptTokens: 120,
        costUsd: 0.01,
      },
      {
        connectionId: 'conn_deleted',
        label: 'conn_deleted',
        provider: 'anthropic',
        deleted: true,
        turns: 1,
        promptTokens: 150,
        completionTokens: 50,
        totalTokens: 200,
        cachedPromptTokens: 0,
        costUsd: 0.02,
      },
      {
        connectionId: null,
        label: '',
        provider: 'openai-compat',
        deleted: false,
        turns: 1,
        promptTokens: 80,
        completionTokens: 20,
        totalTokens: 100,
        cachedPromptTokens: 0,
        costUsd: null,
      },
    ]);
  });

  it('无 connection_id 列的旧 SQLite 库启动迁移后不报错，旧行可读且新行可按连接写入（T-UNIT-R4-02）', async () => {
    const { SqliteScopedStore } = await loadStorageModule();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-usage-migration-'));
    const dbPath = path.join(dir, 'agent-shell.db');
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE usage_events (
          tenant_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          id TEXT NOT NULL,
          chat_id TEXT,
          kind TEXT NOT NULL,
          provider TEXT,
          model TEXT,
          prompt_tokens INTEGER NOT NULL DEFAULT 0,
          completion_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          cached_prompt_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd REAL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (tenant_id, user_id, id)
        );
      `);
      db.prepare(
        `INSERT INTO usage_events
          (tenant_id, user_id, id, chat_id, kind, provider, model, prompt_tokens, completion_tokens, total_tokens, cached_prompt_tokens, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        LOCAL_SCOPE.tenantId,
        LOCAL_SCOPE.userId,
        'legacy-row-1',
        null,
        'chat',
        'deepseek',
        'deepseek-chat',
        120,
        30,
        150,
        0,
        0.005,
        new Date().toISOString(),
      );

      const store = new SqliteScopedStore(db, LOCAL_SCOPE);
      await store.initialize();

      const columns = (db.prepare('PRAGMA table_info(usage_events)').all() as Array<{ name: string }>)
        .map((c) => c.name);
      expect(columns).toContain('connection_id');

      await store.setLlmSettingsDocument({
        defaultConnectionId: 'conn_new',
        connections: [
          {
            id: 'conn_new',
            label: 'Migrated Conn',
            provider: 'openai-compat',
            model: 'deepseek-chat',
            enabled: true,
          },
        ],
      });
      await store.recordUsageEvent({
        chatId: null,
        kind: 'chat',
        provider: 'openai-compat',
        model: 'deepseek-chat',
        connectionId: 'conn_new',
        promptTokens: 200,
        completionTokens: 50,
        totalTokens: 250,
        costUsd: 0.01,
      });

      const summary = await store.getUsageSummary(30);
      expect(summary.totals.totalTokens).toBe(400);
      expect(summary.byModel).toHaveLength(2);
      expect(summary.byConnection).toEqual([
        expect.objectContaining({
          connectionId: 'conn_new',
          label: 'Migrated Conn',
          deleted: false,
          totalTokens: 250,
        }),
        expect.objectContaining({
          connectionId: null,
          label: '',
          deleted: false,
          totalTokens: 150,
        }),
      ]);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { describe, expect, it } from 'vitest';
import {
  buildUsageSummary,
  type UsageSummaryRow,
} from '../../src/storage/usage-summary';

// W6-9 用量归因:getUsageSummary 的纯逻辑(SQL 行 → 面板聚合)。
// LocalStore 顶层加载 better-sqlite3 native module,与 vitest 的 node 运行时
// 二进制不兼容,无法直接实例化;故把聚合逻辑拆成纯函数在此覆盖。

function row(overrides: Partial<UsageSummaryRow>): UsageSummaryRow {
  return {
    model: 'm',
    provider: 'p',
    turns: 1,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    cached_prompt_tokens: 0,
    cost_usd: null,
    partial_turns: 0,
    ...overrides,
  };
}

describe('buildUsageSummary (W6-9)', () => {
  it('returns an empty summary for no rows', () => {
    const s = buildUsageSummary([], 30);
    expect(s.sinceDays).toBe(30);
    expect(s.byModel).toEqual([]);
    expect(s.totals).toEqual({
      turns: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedPromptTokens: 0,
      costUsd: 0,
      partialTurns: 0,
    });
  });

  it('maps snake_case rows to camelCase buckets', () => {
    const s = buildUsageSummary(
      [row({ model: 'deepseek-chat', provider: 'deepseek', turns: 3, prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, cached_prompt_tokens: 12, cost_usd: 0.5 })],
      7,
    );
    expect(s.byModel).toEqual([
      {
        model: 'deepseek-chat',
        provider: 'deepseek',
        turns: 3,
        promptTokens: 100,
        completionTokens: 40,
        totalTokens: 140,
        cachedPromptTokens: 12,
        costUsd: 0.5,
      },
    ]);
  });

  it('keeps costUsd null for buckets whose events are all unpriced', () => {
    const s = buildUsageSummary([row({ model: 'llama3', provider: 'ollama', cost_usd: null })], 30);
    expect(s.byModel[0].costUsd).toBeNull();
  });

  it('sums token totals across buckets', () => {
    const s = buildUsageSummary(
      [
        row({ model: 'a', turns: 2, prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cached_prompt_tokens: 10, cost_usd: 0.2 }),
        row({ model: 'b', turns: 1, prompt_tokens: 300, completion_tokens: 100, total_tokens: 400, cached_prompt_tokens: 0, cost_usd: 0.8 }),
      ],
      30,
    );
    expect(s.totals.turns).toBe(3);
    expect(s.totals.promptTokens).toBe(400);
    expect(s.totals.completionTokens).toBe(150);
    expect(s.totals.totalTokens).toBe(550);
    expect(s.totals.cachedPromptTokens).toBe(10);
  });

  it('excludes unpriced buckets from the total cost but keeps their tokens', () => {
    const s = buildUsageSummary(
      [
        row({ model: 'priced', total_tokens: 100, cost_usd: 0.5 }),
        row({ model: 'local', total_tokens: 999, cost_usd: null }),
      ],
      30,
    );
    // 成本只算有单价的;token 照常全计。
    expect(s.totals.costUsd).toBeCloseTo(0.5, 10);
    expect(s.totals.totalTokens).toBe(1099);
  });

  it('accumulates fractional costs without null-skipping priced buckets', () => {
    const s = buildUsageSummary(
      [row({ model: 'a', cost_usd: 0.001 }), row({ model: 'b', cost_usd: 0.002 })],
      30,
    );
    expect(s.totals.costUsd).toBeCloseTo(0.003, 10);
  });

  it('counts partial-bill turns across buckets, not per bucket', () => {
    // R5: an external-engine child reports no tokens, so the turn's stored
    // totals are a lower bound. The panel must be able to say so instead of
    // presenting the smaller number as the whole bill.
    const s = buildUsageSummary(
      [
        row({ model: 'a', total_tokens: 100, partial_turns: 2 }),
        row({ model: 'b', total_tokens: 50, partial_turns: 0 }),
        row({ model: 'c', total_tokens: 10, partial_turns: 1 }),
      ],
      30,
    );
    expect(s.totals.partialTurns).toBe(3);
    expect(s.totals.totalTokens).toBe(160);
  });

  it('reports zero partial turns when every row is a complete bill', () => {
    const s = buildUsageSummary([row({ total_tokens: 10 })], 30);
    expect(s.totals.partialTurns).toBe(0);
  });

  it('aggregates byConnection with active, deleted, and legacy null buckets (R4)', () => {
    const meta = new Map([
      ['c1', { label: 'Primary DeepSeek', provider: 'openai-compat', model: 'deepseek-chat' }],
    ]);
    const s = buildUsageSummary(
      [row({ model: 'deepseek-chat', total_tokens: 300, cost_usd: 0.3 })],
      30,
      [
        {
          connection_id: 'c1',
          provider: 'openai-compat',
          turns: 2,
          prompt_tokens: 120,
          completion_tokens: 80,
          total_tokens: 200,
          cached_prompt_tokens: 50,
          cost_usd: 0.2,
        },
        {
          connection_id: 'c_removed',
          provider: 'anthropic',
          turns: 1,
          prompt_tokens: 40,
          completion_tokens: 20,
          total_tokens: 60,
          cached_prompt_tokens: 0,
          cost_usd: 0.1,
        },
        {
          connection_id: null,
          provider: 'openai-compat',
          turns: 1,
          prompt_tokens: 30,
          completion_tokens: 10,
          total_tokens: 40,
          cached_prompt_tokens: 0,
          cost_usd: null,
        },
      ],
      meta,
    );
    expect(s.byConnection).toEqual([
      {
        connectionId: 'c1',
        label: 'Primary DeepSeek',
        provider: 'openai-compat',
        deleted: false,
        turns: 2,
        promptTokens: 120,
        completionTokens: 80,
        totalTokens: 200,
        cachedPromptTokens: 50,
        costUsd: 0.2,
      },
      {
        connectionId: 'c_removed',
        label: 'c_removed',
        provider: 'anthropic',
        deleted: true,
        turns: 1,
        promptTokens: 40,
        completionTokens: 20,
        totalTokens: 60,
        cachedPromptTokens: 0,
        costUsd: 0.1,
      },
      {
        connectionId: null,
        label: '',
        provider: 'openai-compat',
        deleted: false,
        turns: 1,
        promptTokens: 30,
        completionTokens: 10,
        totalTokens: 40,
        cachedPromptTokens: 0,
        costUsd: null,
      },
    ]);
  });
});

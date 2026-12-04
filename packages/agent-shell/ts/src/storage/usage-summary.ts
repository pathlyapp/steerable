/**
 * W6-9 用量与成本归因 —— 用量聚合的纯逻辑部分。
 *
 * `LocalStore.getUsageSummary` 负责 SQL(按 model/provider 分桶 GROUP BY),
 * 本模块负责把 SQL 行映射成 `UsageSummary`(逐桶 null-cost 处理 + 总计 reduce)。
 * 拆成纯函数是为了可测:`LocalStore` 顶层加载的 better-sqlite3 native module
 * 与 vitest 的 node 运行时二进制不兼容,无法直接实例化测试。
 *
 * 成本口径:只统计有单价的模型(framework `MODEL_PRICES`);无单价模型的
 * `cost_usd` 存 NULL,SQL `SUM` 全 NULL 得 NULL → 该桶 `costUsd = null`
 * (面板渲染 "—"),且不计入总成本。
 */

/** 一个 model(+provider) 分桶的用量聚合。 */
export interface UsageModelBucket {
  model: string;
  provider: string;
  turns: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens: number;
  /** 该桶成本合计(USD);桶内无一条有单价时为 null(渲染为 "—")。 */
  costUsd: number | null;
}

/** 一个 connection 分桶的用量聚合（R4 多连接归因）。 */
export interface UsageConnectionBucket {
  /** 历史未归因行为 null（界面展示 Legacy / Unattributed）。 */
  connectionId: string | null;
  /** 连接显示名；已删连接保留 id 或 fallback 标签。 */
  label: string;
  provider: string;
  /** 连接已从当前设置文档中删除。 */
  deleted: boolean;
  turns: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens: number;
  costUsd: number | null;
}

/** 用量面板数据 —— 按 model / connection 分桶 + 总计。 */
export interface UsageSummary {
  sinceDays: number;
  byModel: UsageModelBucket[];
  byConnection?: UsageConnectionBucket[];
  totals: {
    turns: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cachedPromptTokens: number;
    /** 所有有单价模型的成本合计(无单价模型不计入)。 */
    costUsd: number;
    /**
     * R5:行数里有多少条只是部分账单(外部引擎子代理不报 token)。
     * 面板据此提示「合计不含部分子代理」，而不是让偏小的数字冒充完整账单。
     */
    partialTurns: number;
  };
}

/** `getUsageSummary` SQL 查询返回的原始行(snake_case 列)。 */
export interface UsageSummaryRow {
  model: string;
  provider: string;
  turns: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_prompt_tokens: number;
  cost_usd: number | null;
  /** R5: how many rows in this bucket are only a partial bill. */
  partial_turns: number;
}

/** `getUsageSummary` 按 connection_id 分桶返回的原始行。 */
export interface UsageConnectionRow {
  connection_id: string | null;
  provider: string;
  turns: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_prompt_tokens: number;
  cost_usd: number | null;
}

export interface UsageConnectionMeta {
  label?: string;
  provider?: string;
  model?: string;
}

/**
 * 把 SQL 分桶行聚合成 `UsageSummary`。
 * 逐桶:`cost_usd` 为 NULL/undefined → `costUsd = null`;否则转 number。
 * 总计:token/轮次直接相加;成本只累加非 null 桶(无单价模型不摊入)。
 */
export function buildUsageSummary(
  rows: UsageSummaryRow[],
  sinceDays: number,
  connectionRows?: UsageConnectionRow[],
  connectionMeta?: ReadonlyMap<string, UsageConnectionMeta>,
): UsageSummary {
  const byModel: UsageModelBucket[] = rows.map((row) => ({
    model: String(row.model),
    provider: String(row.provider),
    turns: Number(row.turns),
    promptTokens: Number(row.prompt_tokens),
    completionTokens: Number(row.completion_tokens),
    totalTokens: Number(row.total_tokens),
    cachedPromptTokens: Number(row.cached_prompt_tokens),
    costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
  }));

  const byConnection: UsageConnectionBucket[] | undefined = connectionRows
    ? connectionRows.map((row) => {
        const rawId = typeof row.connection_id === 'string' && row.connection_id.trim()
          ? row.connection_id.trim()
          : null;
        if (!rawId) {
          return {
            connectionId: null,
            label: '',
            provider: String(row.provider ?? ''),
            deleted: false,
            turns: Number(row.turns),
            promptTokens: Number(row.prompt_tokens),
            completionTokens: Number(row.completion_tokens),
            totalTokens: Number(row.total_tokens),
            cachedPromptTokens: Number(row.cached_prompt_tokens),
            costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
          };
        }
        const meta = connectionMeta?.get(rawId);
        return {
          connectionId: rawId,
          label: meta?.label || meta?.model || rawId,
          provider: meta?.provider || String(row.provider ?? ''),
          deleted: connectionMeta ? !meta : false,
          turns: Number(row.turns),
          promptTokens: Number(row.prompt_tokens),
          completionTokens: Number(row.completion_tokens),
          totalTokens: Number(row.total_tokens),
          cachedPromptTokens: Number(row.cached_prompt_tokens),
          costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
        };
      })
    : undefined;

  const totals = byModel.reduce(
    (acc, b) => ({
      turns: acc.turns + b.turns,
      promptTokens: acc.promptTokens + b.promptTokens,
      completionTokens: acc.completionTokens + b.completionTokens,
      totalTokens: acc.totalTokens + b.totalTokens,
      cachedPromptTokens: acc.cachedPromptTokens + b.cachedPromptTokens,
      costUsd: acc.costUsd + (b.costUsd ?? 0),
    }),
    { turns: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedPromptTokens: 0, costUsd: 0 },
  );

  return {
    sinceDays,
    byModel,
    ...(byConnection ? { byConnection } : {}),
    totals: {
      ...totals,
      // Summed over rows rather than buckets: "how many turns are missing
      // spend" is a fact about the window, not about one model.
      partialTurns: rows.reduce((sum, row) => sum + Number(row.partial_turns ?? 0), 0),
    },
  };
}

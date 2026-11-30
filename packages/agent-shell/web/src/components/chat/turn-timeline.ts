/**
 * Assistant-turn display timeline: reasoning, tool cards, and reply text
 * in call order (think → act → observe → reply), not as two stacked
 * groups.
 *
 * Live streams reconstruct this from SSE order. Persisted assistant
 * metadata may carry the same `timeline` array so history reloads keep
 * the interleaving. Messages without it fall back to tools-then-text.
 */

import type { ExecutedAction } from './ExecutedActionsCard';

export type ProcessTimelineBlock<TTool = unknown> =
  | {
      type: 'reasoning';
      content: string;
      sealed?: boolean;
      startedAtMs?: number;
      durationMs?: number;
    }
  | { type: 'text'; content: string; sealed?: boolean }
  | { type: 'tools'; actions: TTool[] };

export type TurnBlock = ProcessTimelineBlock<ExecutedAction>;

/**
 * 内容指纹：只要屏上会多出/变化一行，它就变。过程面板用它决定「要不要把
 * 视口重新钉到底部」。
 *
 * 只数文本长度与工具条数是不够的：工具结果落回时条数不变、状态却从
 * 「执行中」变「已完成」并展开出摘要，高度会长——那种增长必须也算变化，
 * 否则跟随会在最常见的一种增长上失灵。
 *
 * @param blocks 当前时间线。
 * @returns 稳定的内容指纹。
 */
export function timelineContentSignature(blocks: readonly TurnBlock[]): string {
  return blocks
    .map((block) => {
      if (block.type !== 'tools') return `c${block.content.length}`;
      const rows = block.actions
        .map((action) => `${action.tool}:${action.result === undefined ? 0 : 1}`)
        .join(',');
      return `t${block.actions.length}[${rows}]`;
    })
    .join('|');
}

function freezeReasoningBlock(
  block: Extract<TurnBlock, { type: 'reasoning' }>,
  now: number,
): Extract<TurnBlock, { type: 'reasoning' }> {
  if (block.durationMs != null || block.startedAtMs == null) return block;
  return { ...block, durationMs: Math.max(0, now - block.startedAtMs) };
}

/** Stamp duration on a trailing open reasoning block so the fold can keep 思考时间. */
export function freezeReasoningDurations(
  blocks: TurnBlock[],
  now = Date.now(),
): TurnBlock[] {
  if (blocks.length === 0) return blocks;
  const last = blocks[blocks.length - 1];
  if (last.type !== 'reasoning') return blocks;
  const frozen = freezeReasoningBlock(last, now);
  if (frozen === last) return blocks;
  const next = blocks.slice();
  next[next.length - 1] = frozen;
  return next;
}

export function appendDelta(
  blocks: TurnBlock[],
  type: 'text' | 'reasoning',
  delta: string,
  now = Date.now(),
): TurnBlock[] {
  if (!delta) return blocks;
  const last = blocks[blocks.length - 1];
  if (last && last.type === type && !last.sealed) {
    const next = blocks.slice();
    next[next.length - 1] =
      last.type === 'reasoning'
        ? { ...last, content: last.content + delta }
        : { type, content: last.content + delta };
    return next;
  }
  const frozen = freezeReasoningDurations(blocks, now);
  if (type === 'reasoning') {
    return [...frozen, { type, content: delta, startedAtMs: now }];
  }
  return [...frozen, { type, content: delta }];
}

/**
 * Close the current reasoning/text segment so the next same-kind delta
 * starts a new block. Used at LLM-round boundaries (tool round finished,
 * hook retry, auto-continue) — otherwise consecutive rounds concatenate
 * into one wall of thought and hide the intermediate results between them.
 */
export function sealLastBlock(blocks: TurnBlock[], now = Date.now()): TurnBlock[] {
  if (blocks.length === 0) return blocks;
  const last = blocks[blocks.length - 1];
  if (last.type === 'tools' || last.sealed) return blocks;
  const next = blocks.slice();
  next[next.length - 1] =
    last.type === 'reasoning'
      ? { ...freezeReasoningBlock(last, now), sealed: true }
      : { ...last, sealed: true };
  return next;
}

export function syncTools(
  blocks: TurnBlock[],
  actions: ExecutedAction[],
  now = Date.now(),
): TurnBlock[] {
  let placed = 0;
  for (const block of blocks) {
    if (block.type === 'tools') placed += block.actions.length;
  }

  const next: TurnBlock[] = freezeReasoningDurations(blocks, now).map((block) =>
    block.type === 'tools' ? { type: 'tools', actions: [...block.actions] } : block,
  );

  let idx = 0;
  for (const block of next) {
    if (block.type !== 'tools') continue;
    for (let i = 0; i < block.actions.length; i += 1) {
      if (idx < actions.length) {
        block.actions[i] = actions[idx];
        idx += 1;
      }
    }
  }

  const added = actions.slice(placed);
  if (added.length === 0) return next;

  const last = next[next.length - 1];
  if (last && last.type === 'tools') {
    next[next.length - 1] = { type: 'tools', actions: [...last.actions, ...added] };
  } else {
    next.push({ type: 'tools', actions: added });
  }
  return next;
}

/** Legacy history: all tools, then the concatenated reply. */
export function fallbackTimeline(
  content: string,
  actions: ExecutedAction[] | undefined,
): TurnBlock[] {
  const blocks: TurnBlock[] = [];
  if (actions && actions.length > 0) {
    blocks.push({ type: 'tools', actions });
  }
  if (content) {
    blocks.push({ type: 'text', content });
  }
  return blocks;
}

export function parseTurnBlocks(raw: unknown): TurnBlock[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const blocks: TurnBlock[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const rec = item as Record<string, unknown>;
    if (rec.type === 'text' || rec.type === 'reasoning') {
      if (typeof rec.content !== 'string') return null;
      const block: TurnBlock =
        rec.type === 'reasoning'
          ? {
              type: 'reasoning',
              content: rec.content,
              ...(rec.sealed === true ? { sealed: true } : {}),
              ...(typeof rec.startedAtMs === 'number' && Number.isFinite(rec.startedAtMs)
                ? { startedAtMs: rec.startedAtMs }
                : {}),
              ...(typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs)
                ? { durationMs: rec.durationMs }
                : {}),
            }
          : {
              type: 'text',
              content: rec.content,
              ...(rec.sealed === true ? { sealed: true } : {}),
            };
      blocks.push(block);
      continue;
    }
    if (rec.type === 'tools') {
      if (!Array.isArray(rec.actions)) return null;
      blocks.push({ type: 'tools', actions: rec.actions as ExecutedAction[] });
      continue;
    }
    return null;
  }
  return blocks;
}

/**
 * Trailing text is the final conclusion — but only after the turn finishes.
 * While streaming, every text block stays in the process as a post-think
 * response so the next reasoning burst cannot restyle it as thinking.
 *
 * When a finished turn ends with terminal housekeeping tool calls (`todo_write`
 * marking all items done, or `present_files`) emitted alongside the final text,
 * promote that concluding text block to `answer` while keeping the housekeeping
 * tools inside `process`.
 */
export function splitTurnProcess<TTool = ExecutedAction>(
  blocks: ReadonlyArray<ProcessTimelineBlock<TTool>>,
  options?: {
    finalize?: boolean;
    isTrailingHousekeepingTool?: (action: TTool) => boolean;
  },
): {
  process: ProcessTimelineBlock<TTool>[];
  answer: Extract<ProcessTimelineBlock<TTool>, { type: 'text' }>[];
} {
  const finalize = options?.finalize ?? true;
  if (!finalize) {
    return { process: [...blocks], answer: [] };
  }
  let split = blocks.length;
  while (split > 0 && blocks[split - 1]!.type === 'text') split -= 1;
  if (split < blocks.length) {
    return {
      process: blocks.slice(0, split),
      answer: blocks.slice(split) as Extract<ProcessTimelineBlock<TTool>, { type: 'text' }>[],
    };
  }

  const isHousekeeping = options?.isTrailingHousekeepingTool;
  if (isHousekeeping) {
    let housekeepingStart = blocks.length;
    while (housekeepingStart > 0) {
      const candidate = blocks[housekeepingStart - 1]!;
      if (
        candidate.type === 'tools' &&
        candidate.actions.length > 0 &&
        candidate.actions.every(isHousekeeping)
      ) {
        housekeepingStart -= 1;
      } else {
        break;
      }
    }
    if (housekeepingStart < blocks.length) {
      let answerStart = housekeepingStart;
      while (answerStart > 0 && blocks[answerStart - 1]!.type === 'text') {
        answerStart -= 1;
      }
      const trailingAnswer = blocks.slice(answerStart, housekeepingStart) as Array<
        Extract<ProcessTimelineBlock<TTool>, { type: 'text' }>
      >;
      if (trailingAnswer.some((block) => block.content.trim().length > 0)) {
        return {
          process: [...blocks.slice(0, answerStart), ...blocks.slice(housekeepingStart)],
          answer: trailingAnswer,
        };
      }
    }
  }

  return {
    process: [...blocks],
    answer: [],
  };
}

/**
 * Filter thinking blocks and merge consecutive tool groups that become adjacent
 * once reasoning is hidden (Codex-style compact process presentation).
 */
export function compactProcessBlocks<TTool>(
  process: ReadonlyArray<ProcessTimelineBlock<TTool>>,
  options: { hideThinking: boolean; mergeAdjacentTools?: boolean },
): ProcessTimelineBlock<TTool>[] {
  if (!options.hideThinking) return [...process];
  const mergeAdjacentTools = options.mergeAdjacentTools ?? true;
  const out: ProcessTimelineBlock<TTool>[] = [];
  for (const block of process) {
    if (block.type === 'reasoning') continue;
    if (block.type === 'tools' && mergeAdjacentTools) {
      const prev = out[out.length - 1];
      if (prev && prev.type === 'tools') {
        out[out.length - 1] = {
          type: 'tools',
          actions: [...prev.actions, ...block.actions],
        };
        continue;
      }
    }
    out.push(block);
  }
  return out;
}

export function countProcessTools(
  process: ReadonlyArray<ProcessTimelineBlock<unknown>>,
): number {
  let n = 0;
  for (const block of process) {
    if (block.type === 'tools') n += block.actions.length;
  }
  return n;
}

export function countProcessReasoning(
  process: ReadonlyArray<ProcessTimelineBlock<unknown>>,
): number {
  let n = 0;
  for (const block of process) {
    if (block.type === 'reasoning' && block.content.trim().length > 0) n += 1;
  }
  return n;
}

export function processHasReasoning(
  process: ReadonlyArray<ProcessTimelineBlock<unknown>>,
): boolean {
  return process.some((block) => block.type === 'reasoning' && block.content.trim().length > 0);
}

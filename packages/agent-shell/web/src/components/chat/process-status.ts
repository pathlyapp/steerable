/**
 * Work-row summary vs per-thinking-fold live stats.
 * Footer tok/s is the model HTTP-stream generation speed across every
 * output stage (reasoning + reply), excluding tool-wait gaps.
 */

import { t } from '@/i18n';
import { formatElapsedCompact } from './elapsed';
import {
  deriveActionStatusInfo,
  parseImageAction,
  resolveActionCard,
} from './executed-actions-model';
import {
  countProcessReasoning,
  countProcessTools,
  type ProcessTimelineBlock,
  type TurnBlock,
} from './turn-timeline';

/** Fallback thinking duration for legacy timelines that never stored durationMs. */
export function estimateReasoningDurationMs(content: string): number | undefined {
  const tokens = estimateTextTokens(content);
  if (tokens < 4) return undefined;
  return Math.max(1000, Math.round((tokens / 35) * 1000));
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  return Math.ceil(cjk * 0.6 + (text.length - cjk) * 0.25);
}

export function formatTokenSpeed(tokens: number, elapsedMs: number): string | null {
  if (tokens < 1 || elapsedMs < 400) return null;
  const perSec = tokens / (elapsedMs / 1000);
  if (perSec < 0.5) return null;
  const shown = perSec >= 10 ? Math.round(perSec) : Math.round(perSec * 10) / 10;
  return `${shown} tok/s`;
}

export function lastToolsAreRunning(process: TurnBlock[]): boolean {
  const last = process[process.length - 1];
  if (last?.type !== 'tools' || last.actions.length === 0) return false;
  return last.actions.some((action) => action.result == null);
}

export function activeToolNames(process: TurnBlock[]): string[] {
  for (let i = process.length - 1; i >= 0; i -= 1) {
    const block = process[i];
    if (block.type !== 'tools' || block.actions.length === 0) continue;
    const running = block.actions.filter((action) => action.result == null);
    const source = running.length > 0 ? running : block.actions;
    return source.slice(-2).map((action) => action.tool);
  }
  return [];
}

function formatElapsedPart(
  isLive: boolean,
  elapsedMs: number | undefined,
): string | null {
  if (elapsedMs == null) return null;
  if (!isLive && elapsedMs < 1000) return null;
  return formatElapsedCompact(elapsedMs);
}

function countFailedProcessTools(process: ReadonlyArray<ProcessTimelineBlock<unknown>>): number {
  let failed = 0;
  for (const block of process) {
    if (block.type !== 'tools') continue;
    for (const raw of block.actions) {
      if (!raw || typeof raw !== 'object') continue;
      const candidate = raw as { tool?: unknown; arguments?: unknown; result?: unknown };
      if (typeof candidate.tool !== 'string') continue;
      if (candidate.result === undefined || candidate.result === null) continue;
      const info = deriveActionStatusInfo({
        tool: candidate.tool,
        arguments: candidate.arguments,
        result: candidate.result,
      });
      if (info.status === 'failed') failed += 1;
    }
  }
  return failed;
}

function blockPhase(block: ProcessTimelineBlock<unknown>): number {
  if (block.type === 'reasoning') return 0;
  if (block.type === 'text') return 1;
  return 2;
}

function countHistoryStages(process: ReadonlyArray<ProcessTimelineBlock<unknown>>): number {
  if (process.length === 0) return 0;
  let stages = 1;
  for (let i = 1; i < process.length; i += 1) {
    if (blockPhase(process[i]!) <= blockPhase(process[i - 1]!)) {
      stages += 1;
    }
  }
  return stages;
}

/**
 * L0 turn disclosure header (Codex `FinalMessageSeparator` / `TurnRow::Prompt` style):
 * - Streaming: compact `Working`
 * - Finished (`elapsed >= 1s`): concise `Worked for {elapsed}` (appending `· N failed` only when the turn failed)
 * - Finished (`< 1s` or untimed): fallback to concise process counts
 */
export function processStatusLabel(input: {
  process: ReadonlyArray<ProcessTimelineBlock<unknown>>;
  isStreaming: boolean;
  elapsedMs?: number;
  hideThinking?: boolean;
  turnFailed?: boolean;
}): string {
  const { process, isStreaming, elapsedMs, hideThinking, turnFailed } = input;
  if (isStreaming) return t('Working');

  const elapsed = formatElapsedPart(false, elapsedMs);
  const failedCount = turnFailed ? countFailedProcessTools(process) : 0;
  if (elapsed) {
    const base = t('Worked for {elapsed}', { elapsed });
    return failedCount > 0 ? `${base} · ${t('{count} failed', { count: failedCount })}` : base;
  }

  const parts: string[] = [];
  const thinks = hideThinking ? 0 : countProcessReasoning(process);
  const tools = countProcessTools(process);
  if (thinks > 0) parts.push(t('Thought {count} times', { count: thinks }));
  if (tools > 0) parts.push(t('{count} tool calls', { count: tools }));
  if (failedCount > 0) parts.push(t('{count} failed', { count: failedCount }));
  if (parts.length === 0) return t('Run process');
  return parts.join(' · ');
}

type HistoryStageCategory = 'skill' | 'edit' | 'explore' | 'run' | 'image' | 'web';

function classifyHistoryStageAction(raw: unknown): HistoryStageCategory | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as {
    tool?: unknown;
    arguments?: unknown;
    result?: unknown;
    view?: { card?: 'generic' | 'terminal' | 'diff' | 'search' | 'read' | 'web'; declared?: boolean };
  };
  if (typeof candidate.tool !== 'string') return null;
  const tool = candidate.tool;
  if (tool === 'load_skill' || tool === 'read_skill' || tool === 'activate_skill') {
    return 'skill';
  }
  if (candidate.arguments && typeof candidate.arguments === 'object') {
    const pathArg = (candidate.arguments as { path?: unknown; file_path?: unknown }).path
      ?? (candidate.arguments as { file_path?: unknown }).file_path;
    if (typeof pathArg === 'string' && /(?:^|[/\\])SKILL\.md$/i.test(pathArg)) {
      return 'skill';
    }
  }
  if (
    tool === 'view_image' ||
    tool === 'render_office_preview' ||
    parseImageAction({ tool, arguments: candidate.arguments, result: candidate.result }) !== null
  ) {
    return 'image';
  }
  const info = deriveActionStatusInfo({
    tool,
    arguments: candidate.arguments,
    result: candidate.result,
  });
  if (info.classifiedShell) {
    if (
      info.classifiedShell.kind === 'search' ||
      info.classifiedShell.kind === 'list' ||
      info.classifiedShell.kind === 'read'
    ) {
      return 'explore';
    }
    return 'run';
  }
  const card = resolveActionCard({ tool, view: candidate.view });
  if (card === 'diff') return 'edit';
  if (card === 'read' || card === 'search') return 'explore';
  if (card === 'web') return 'web';
  if (
    card === 'terminal' ||
    tool === 'run_code' ||
    tool.includes('exec') ||
    tool.includes('shell') ||
    tool.includes('snippet')
  ) {
    return 'run';
  }
  return null;
}

function categoryLabel(category: HistoryStageCategory): string {
  switch (category) {
    case 'skill':
      return t('used skills');
    case 'edit':
      return t('edited files');
    case 'explore':
      return t('explored files');
    case 'run':
      return t('ran commands');
    case 'image':
      return t('viewed images');
    case 'web':
      return t('searched the web');
  }
}

function summarizeHistoryStageCategories(
  process: ReadonlyArray<ProcessTimelineBlock<unknown>>,
): string | null {
  const counts = new Map<HistoryStageCategory, { count: number; order: number }>();
  let order = 0;
  for (const block of process) {
    if (block.type !== 'tools') continue;
    for (const raw of block.actions) {
      const cat = classifyHistoryStageAction(raw);
      if (!cat) continue;
      const prev = counts.get(cat);
      if (prev) {
        prev.count += 1;
      } else {
        counts.set(cat, { count: 1, order: order++ });
      }
    }
  }
  if (counts.size === 0) return null;
  const top = [...counts.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[1].order - b[1].order)
    .slice(0, 2)
    .map(([cat]) => categoryLabel(cat));
  return top.join(t(', '));
}

/**
 * Single-line summary for folded prior process steps so only the latest stage
 * (`thinking` / `output` / latest single tool) remains directly visible.
 */
export function completedHistoryLabel(
  process: ReadonlyArray<ProcessTimelineBlock<unknown>>,
  options?: { showFailedCount?: boolean },
): string {
  const tools = countProcessTools(process);
  const failedCount = options?.showFailedCount ? countFailedProcessTools(process) : 0;
  const steps = tools > 0 ? tools : countHistoryStages(process);
  const stageSummary = steps >= 3 ? summarizeHistoryStageCategories(process) : null;
  const base =
    steps === 1
      ? t('Completed 1 step')
      : stageSummary
        ? t('Completed {count} steps · {summary}', { count: steps, summary: stageSummary })
        : t('Completed {count} steps', { count: steps });
  return failedCount > 0 ? `${base} · ${t('{count} failed', { count: failedCount })}` : base;
}

/** Per-round 思考 fold: live time, or frozen duration after that round ends. */
export function thinkingFoldLabel(input: {
  content: string;
  isLive: boolean;
  elapsedMs?: number;
}): string {
  const elapsed = formatElapsedPart(input.isLive, input.elapsedMs);
  if (input.isLive) {
    return elapsed ? t('Thinking · {elapsed}', { elapsed }) : t('Thinking...');
  }
  return elapsed ? t('Thought for {elapsed}', { elapsed }) : t('Thinking');
}

/** Reasoning + reply tokens for the message-footer tok/s. */
export function estimateTurnTokens(blocks: TurnBlock[], fallbackContent = ''): number {
  if (blocks.length === 0) return estimateTextTokens(fallbackContent);
  let tokens = 0;
  for (const block of blocks) {
    if (block.type === 'reasoning' || block.type === 'text') {
      tokens += estimateTextTokens(block.content);
    }
  }
  return tokens;
}

/** Snapshot of model-request generation speed (all LLM output stages). */
export type LlmSpeedSnapshot = {
  tokens: number;
  elapsedMs: number;
  live: boolean;
  closedMs: number;
  requestStartedAt: number | null;
};

export function parseLlmSpeedPayload(payload: unknown): LlmSpeedSnapshot | null {
  if (!payload || typeof payload !== 'object') return null;
  const value = payload as Record<string, unknown>;
  if (typeof value.tokens !== 'number' || typeof value.elapsedMs !== 'number') {
    return null;
  }
  return {
    tokens: value.tokens,
    elapsedMs: value.elapsedMs,
    live: value.live === true,
    closedMs: typeof value.closedMs === 'number' ? value.closedMs : value.elapsedMs,
    requestStartedAt:
      typeof value.requestStartedAt === 'number' ? value.requestStartedAt : null,
  };
}

export function llmRequestElapsedMs(
  snap: LlmSpeedSnapshot | null | undefined,
  now: number,
): number {
  if (!snap) return 0;
  if (snap.live && snap.requestStartedAt != null) {
    return snap.closedMs + Math.max(0, now - snap.requestStartedAt);
  }
  return snap.elapsedMs;
}

/**
 * Accumulates tokens + elapsed only while the model is streaming.
 * `endRequest` freezes the current burst so tool waits do not dilute tok/s.
 */
export class LlmRequestSpeedTracker {
  private requestStartedAt: number | null = null;
  private requestText = '';
  private closedText = '';
  private closedMs = 0;

  noteOutput(delta: string, now = Date.now()): LlmSpeedSnapshot {
    if (delta) {
      if (this.requestStartedAt == null) this.requestStartedAt = now;
      this.requestText += delta;
    }
    return this.snapshot(now);
  }

  endRequest(now = Date.now()): LlmSpeedSnapshot {
    if (this.requestStartedAt != null) {
      this.closedText += this.requestText;
      this.closedMs += Math.max(0, now - this.requestStartedAt);
      this.requestStartedAt = null;
      this.requestText = '';
    }
    return this.snapshot(now);
  }

  snapshot(now = Date.now()): LlmSpeedSnapshot {
    const tokens = estimateTextTokens(this.closedText + this.requestText);
    let elapsedMs = this.closedMs;
    if (this.requestStartedAt != null) {
      elapsedMs += Math.max(0, now - this.requestStartedAt);
    }
    return {
      tokens,
      elapsedMs,
      live: this.requestStartedAt != null,
      closedMs: this.closedMs,
      requestStartedAt: this.requestStartedAt,
    };
  }
}

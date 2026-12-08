import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { LuChevronDown, LuChevronRight, LuSearch } from 'react-icons/lu';
import {
  useThinkingDisplay,
  type ThinkingDisplayMode,
} from '@/lib/show-thinking-content';
import {
  summarizeFoldedRoundKinds,
  type FoldableRoundActionKind,
} from './executed-actions-model';
import {
  completedHistoryLabel,
  estimateReasoningDurationMs,
  processStatusLabel,
  thinkingFoldLabel,
} from './process-status';
import { Markdown } from './Markdown';
import {
  compactProcessBlocks,
  splitTurnProcess,
  type ProcessTimelineBlock,
} from './turn-timeline';

/**
 * Shared Codex / DeepSeek-style turn process disclosure.
 *
 * Separates intermediate process steps (`reasoning`, `tools`, pre-tool `text`)
 * from the trailing final answer, tracks per-round thinking durations while
 * streaming, and collapses finished work behind one summary line. When
 * `thinkingDisplay === 'hidden'`, reasoning blocks are filtered out and
 * adjacent tool groups merge into a single block.
 */

export const THINKING_PEEK_LINES = 5;
/** 思考正文行高（`leading-snug`）。 */
const THINKING_LINE_HEIGHT = 1.375;
/**
 * 最多 5 行：用 max-height，短思考按内容收，不撑空。
 * 不用 CSS `lh`：Windows Electron 在中文字体尚未就绪时 `lh` 会算成 0，
 * 思考 peek 整块消失，字体加载后又把主列表高度撑跳。
 */
export const THINKING_PEEK_HEIGHT = `${THINKING_PEEK_LINES * THINKING_LINE_HEIGHT}em`;

const TIMELINE_FOLD_BUTTON =
  'inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-xs text-agent-muted-foreground transition-colors hover:bg-agent-muted/55 hover:text-agent-foreground';

const THINKING_TEXT =
  'ml-3 border-l border-agent-border/70 pl-[11px] text-xs leading-snug text-agent-muted-foreground';

function splitThinkingParagraphs(content: string): string[] {
  return content.split(/\n{2,}/).filter((part) => part.length > 0);
}

function ReasoningBody({
  content,
  showCursor,
}: {
  content: string;
  showCursor?: boolean;
}) {
  const parts = splitThinkingParagraphs(content);
  return (
    <>
      <div className="space-y-1">
        {parts.map((part, index) => (
          <div key={index} className="whitespace-pre-wrap break-words">
            <Markdown inlineParagraph>{part}</Markdown>
          </div>
        ))}
      </div>
      {showCursor ? (
        <span className="ml-0.5 inline-block h-3 w-[2px] animate-agent-cursor-blink bg-agent-muted-foreground/60 align-text-bottom" />
      ) : null}
    </>
  );
}

export function resolveThinkingDisplay(
  preference: ThinkingDisplayMode,
  thinkingDisplay?: ThinkingDisplayMode,
  showThinkingContent?: boolean,
): ThinkingDisplayMode {
  if (thinkingDisplay) return thinkingDisplay;
  if (showThinkingContent === true) return 'full';
  if (showThinkingContent === false) return 'peek';
  return preference;
}

function useLiveNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [enabled]);
  return now;
}

function ReasoningPane({
  content,
  showCursor,
  clipped,
}: {
  content: string;
  showCursor?: boolean;
  clipped?: boolean;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!clipped) return;
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [clipped, content]);
  const body = (
    <div className={THINKING_TEXT}>
      <ReasoningBody content={content} showCursor={showCursor} />
    </div>
  );
  if (!clipped) return body;
  return (
    <div
      ref={scrollerRef}
      className="overflow-y-auto overflow-anchor-none [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden"
      style={{ maxHeight: THINKING_PEEK_HEIGHT }}
      data-thinking-peek=""
      data-testid="thinking-peek"
      data-peek-lines={THINKING_PEEK_LINES}
    >
      {body}
    </div>
  );
}

function ThinkingFold({
  content,
  label,
  showCursor,
  mode,
  defaultOpen,
}: {
  content: string;
  label: string;
  showCursor?: boolean;
  mode: ThinkingDisplayMode;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => {
    setOpen(defaultOpen);
  }, [defaultOpen]);

  if (mode === 'hidden') return null;

  return (
    <div className="space-y-1" data-testid="turn-thinking">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className={TIMELINE_FOLD_BUTTON}
        aria-expanded={open}
        data-thinking-fold=""
      >
        {open ? (
          <LuChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <LuChevronRight className="h-3 w-3 shrink-0" />
        )}
        <span className="truncate">{label}</span>
      </button>
      {open ? (
        <ReasoningPane
          content={content}
          showCursor={showCursor}
          clipped={mode === 'peek'}
        />
      ) : null}
    </div>
  );
}

function StreamingHistoryFold({
  label,
  open,
  onToggle,
  children,
}: {
  label: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1" data-testid="turn-history-section">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        data-testid="turn-history-fold"
        className={TIMELINE_FOLD_BUTTON}
      >
        {open ? (
          <LuChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <LuChevronRight className="h-3 w-3 shrink-0" />
        )}
        <span className="truncate">{label}</span>
      </button>
      {open ? (
        <div className="ml-3 space-y-1 border-l border-agent-border/50 pl-2">
          {children}
        </div>
      ) : null}
    </div>
  );
}

function ProcessRoundsFold({
  summary,
  isSearchOnly,
  collapsedPreview,
  children,
}: {
  summary: string;
  isSearchOnly: boolean;
  collapsedPreview?: (controls: { expand: () => void }) => ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-0.5" data-testid="turn-rounds-section">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        data-testid="turn-rounds-fold"
        className={TIMELINE_FOLD_BUTTON}
      >
        {open ? (
          <LuChevronDown className="h-3 w-3 shrink-0" />
        ) : isSearchOnly ? (
          <LuSearch className="h-3 w-3 shrink-0" />
        ) : (
          <LuChevronRight className="h-3 w-3 shrink-0" />
        )}
        <span className="truncate">{summary}</span>
      </button>
      {!open && collapsedPreview
        ? collapsedPreview({ expand: () => setOpen(true) })
        : null}
      {open ? (
        <div className="ml-3 space-y-1 border-l border-agent-border/50 pl-2">
          {children}
        </div>
      ) : null}
    </div>
  );
}

export interface IndexedProcessBlock<TTool = unknown> {
  block: ProcessTimelineBlock<TTool>;
  index: number;
}

export type ProcessDisplaySegment<TTool = unknown> =
  | { kind: 'entry'; entry: IndexedProcessBlock<TTool> }
  | {
      kind: 'round-fold';
      firstIndex: number;
      summary: string;
      isSearchOnly: boolean;
      entries: IndexedProcessBlock<TTool>[];
    };

type RoundFoldFlavor = 'routine' | 'image';

function classifyToolsBlockForRoundFold<TTool>(
  actions: readonly TTool[],
  classifyAction: (action: TTool) => FoldableRoundActionKind | null,
): { flavor: RoundFoldFlavor; kinds: FoldableRoundActionKind[] } | null {
  if (actions.length === 0) return null;
  const kinds: FoldableRoundActionKind[] = [];
  for (const action of actions) {
    const kind = classifyAction(action);
    if (kind === null) return null;
    kinds.push(kind);
  }
  const allImage = kinds.every((kind) => kind === 'image');
  if (allImage) return { flavor: 'image', kinds };
  const anyImage = kinds.some((kind) => kind === 'image');
  if (anyImage) return null;
  return { flavor: 'routine', kinds };
}

/**
 * Fold ≥ 2 consecutive settled routine rounds (`[reasoning?] + tools`) or
 * consecutive `view_image` rounds into a single expandable summary row so
 * expanded multi-round timelines surface failures and milestones instead of
 * walls of single-tool rounds.
 */
export function groupProcessEntries<TTool>(
  entries: ReadonlyArray<IndexedProcessBlock<TTool>>,
  options: {
    classifyAction?: (action: TTool) => FoldableRoundActionKind | null;
    liveReasoningIndex?: number;
  },
): ProcessDisplaySegment<TTool>[] {
  const { classifyAction, liveReasoningIndex } = options;
  if (!classifyAction || entries.length === 0) {
    return entries.map((entry) => ({ kind: 'entry', entry }));
  }

  const segments: ProcessDisplaySegment<TTool>[] = [];
  let bufferFlavor: RoundFoldFlavor | null = null;
  let bufferUnits: Array<{
    entries: IndexedProcessBlock<TTool>[];
    kinds: FoldableRoundActionKind[];
  }> = [];

  const flushBuffer = () => {
    if (bufferUnits.length === 0) return;
    if (bufferUnits.length >= 2) {
      const flatEntries = bufferUnits.flatMap((unit) => unit.entries);
      const flatKinds = bufferUnits.flatMap((unit) => unit.kinds);
      const { summary, isSearchOnly } = summarizeFoldedRoundKinds(flatKinds);
      segments.push({
        kind: 'round-fold',
        firstIndex: flatEntries[0]!.index,
        summary,
        isSearchOnly,
        entries: flatEntries,
      });
    } else {
      for (const entry of bufferUnits[0]!.entries) {
        segments.push({ kind: 'entry', entry });
      }
    }
    bufferFlavor = null;
    bufferUnits = [];
  };

  let cursor = 0;
  while (cursor < entries.length) {
    const current = entries[cursor]!;
    if (
      current.block.type === 'reasoning' &&
      current.index !== liveReasoningIndex &&
      cursor + 1 < entries.length &&
      entries[cursor + 1]!.block.type === 'tools'
    ) {
      const next = entries[cursor + 1]!;
      const nextTools = next.block as Extract<ProcessTimelineBlock<TTool>, { type: 'tools' }>;
      const classified = classifyToolsBlockForRoundFold(nextTools.actions, classifyAction);
      if (classified) {
        if (bufferFlavor !== null && bufferFlavor !== classified.flavor) {
          flushBuffer();
        }
        bufferFlavor = classified.flavor;
        bufferUnits.push({ entries: [current, next], kinds: classified.kinds });
        cursor += 2;
        continue;
      }
      // Keep a round's reasoning paired right above its high-value tools block.
      flushBuffer();
      segments.push({ kind: 'entry', entry: current });
      segments.push({ kind: 'entry', entry: next });
      cursor += 2;
      continue;
    }

    if (current.block.type === 'tools') {
      const classified = classifyToolsBlockForRoundFold(current.block.actions, classifyAction);
      if (classified) {
        if (bufferFlavor !== null && bufferFlavor !== classified.flavor) {
          flushBuffer();
        }
        bufferFlavor = classified.flavor;
        bufferUnits.push({ entries: [current], kinds: classified.kinds });
        cursor += 1;
        continue;
      }
    }

    flushBuffer();
    segments.push({ kind: 'entry', entry: current });
    cursor += 1;
  }

  flushBuffer();
  return segments;
}

function blockPhase<TTool>(block: ProcessTimelineBlock<TTool>): number {
  if (block.type === 'reasoning') return 0;
  if (block.type === 'text') return 1;
  return 2;
}

function selectFeaturedToolIndex<TTool>(
  actions: readonly TTool[],
  isToolRunning?: (action: TTool) => boolean,
  isInteractiveRunningTool?: (action: TTool) => boolean,
  isBackgroundHousekeepingTool?: (action: TTool) => boolean,
): number {
  if (isInteractiveRunningTool) {
    for (let i = actions.length - 1; i >= 0; i -= 1) {
      if (isInteractiveRunningTool(actions[i]!)) return i;
    }
  }
  if (isToolRunning) {
    for (let i = actions.length - 1; i >= 0; i -= 1) {
      if (isToolRunning(actions[i]!)) return i;
    }
  }
  if (isBackgroundHousekeepingTool && actions.length > 1) {
    for (let i = actions.length - 1; i >= 0; i -= 1) {
      if (!isBackgroundHousekeepingTool(actions[i]!)) return i;
    }
  }
  return actions.length - 1;
}

export type ProcessStageSegment<TTool = unknown> =
  | {
      kind: 'history-fold';
      key: string;
      entries: IndexedProcessBlock<TTool>[];
    }
  | {
      kind: 'entry';
      entry: IndexedProcessBlock<TTool>;
    };

function partitionNonTextTail<TTool>(
  tail: ReadonlyArray<IndexedProcessBlock<TTool>>,
  options?: {
    isToolRunning?: (action: TTool) => boolean;
    isInteractiveRunningTool?: (action: TTool) => boolean;
    isBackgroundHousekeepingTool?: (action: TTool) => boolean;
  },
): ProcessStageSegment<TTool>[] {
  if (tail.length === 0) return [];
  const lastPos = tail.length - 1;
  let stagePos = lastPos;
  let earliestPhase = blockPhase(tail[lastPos]!.block);
  while (stagePos > 0) {
    const prevPhase = blockPhase(tail[stagePos - 1]!.block);
    if (prevPhase < earliestPhase) {
      stagePos -= 1;
      earliestPhase = prevPhase;
    } else {
      break;
    }
  }

  const priorEntries = tail.slice(0, stagePos);
  const lastEntry = tail[lastPos]!;
  let historyEntries: IndexedProcessBlock<TTool>[];
  let stageEntries: IndexedProcessBlock<TTool>[];

  if (lastEntry.block.type === 'tools' && lastEntry.block.actions.length > 0) {
    const featuredIdx = selectFeaturedToolIndex(
      lastEntry.block.actions,
      options?.isToolRunning,
      options?.isInteractiveRunningTool,
      options?.isBackgroundHousekeepingTool,
    );
    const featured = lastEntry.block.actions[featuredIdx]!;
    const otherActions = lastEntry.block.actions.filter((_, idx) => idx !== featuredIdx);
    historyEntries =
      otherActions.length > 0
        ? [
            ...priorEntries,
            { block: { type: 'tools', actions: otherActions }, index: lastEntry.index },
          ]
        : [...priorEntries];
    stageEntries = [
      ...tail.slice(stagePos, lastPos),
      { block: { type: 'tools', actions: [featured] }, index: lastEntry.index },
    ];
  } else {
    historyEntries = [...priorEntries];
    stageEntries = tail.slice(stagePos);
  }

  const out: ProcessStageSegment<TTool>[] = [];
  if (historyEntries.length > 0) {
    out.push({
      kind: 'history-fold',
      key: `tail-${historyEntries[0]!.index}`,
      entries: historyEntries,
    });
  }
  for (const entry of stageEntries) {
    out.push({ kind: 'entry', entry });
  }
  return out;
}

/**
 * Partition `visibleProcess` in Codex commentary style:
 * - Intermediate `text` blocks (non-thinking, non-tool progress narration) stay
 *   directly visible in chronological order whenever the process section is open
 *   (during streaming and when `Worked for Xs` is expanded).
 * - Only `reasoning` and `tools` steps fold into `StreamingHistoryFold`s, keeping
 *   the latest single stage visible at the tail.
 */
export function partitionProcessSegments<TTool>(
  visibleProcess: ReadonlyArray<ProcessTimelineBlock<TTool>>,
  options?: {
    isToolRunning?: (action: TTool) => boolean;
    isInteractiveRunningTool?: (action: TTool) => boolean;
    isBackgroundHousekeepingTool?: (action: TTool) => boolean;
  },
): ProcessStageSegment<TTool>[] {
  if (visibleProcess.length === 0) return [];
  const lastIndex = visibleProcess.length - 1;
  const segments: ProcessStageSegment<TTool>[] = [];
  let buffer: IndexedProcessBlock<TTool>[] = [];

  const flushPreTextBuffer = () => {
    if (buffer.length === 0) return;
    if (buffer.length === 1 && buffer[0]!.block.type === 'reasoning') {
      segments.push({ kind: 'entry', entry: buffer[0]! });
    } else {
      segments.push({
        kind: 'history-fold',
        key: `pre-${buffer[0]!.index}`,
        entries: buffer,
      });
    }
    buffer = [];
  };

  for (let index = 0; index < visibleProcess.length; index += 1) {
    const block = visibleProcess[index]!;
    if (block.type === 'text') {
      if (block.content.trim().length === 0 && index < lastIndex) {
        continue;
      }
      flushPreTextBuffer();
      segments.push({ kind: 'entry', entry: { block, index } });
    } else {
      buffer.push({ block, index });
    }
  }

  segments.push(...partitionNonTextTail(buffer, options));
  return segments;
}

export interface TurnProcessTimelineProps<TTool = unknown> {
  blocks: ReadonlyArray<ProcessTimelineBlock<TTool>>;
  isStreaming: boolean;
  /** True only when the turn terminated in failure; hides self-healed tool error counts on succeeded turns. */
  turnFailed?: boolean;
  startedAtMs?: number;
  durationMs?: number;
  thinkingDisplay?: ThinkingDisplayMode;
  showThinkingContent?: boolean;
  collapseWhenFinished?: boolean;
  /** Fold prior stages behind a single summary line, showing only the latest stage. Defaults to `collapseWhenFinished`. */
  collapsePriorStages?: boolean;
  /** Predicate identifying in-flight tool items so active tasks win over settled ones in the latest stage. */
  isToolRunning?: (action: TTool) => boolean;
  /** Predicate identifying interactive tools waiting on user input (`ask_user`), kept visible over sibling tools. */
  isInteractiveRunningTool?: (action: TTool) => boolean;
  /** Predicate identifying terminal housekeeping tools (`todo_write` all done, `present_files`) after final text. */
  isTrailingHousekeepingTool?: (action: TTool) => boolean;
  /** Predicate identifying progress bookkeeping tools (`todo_write`) deprioritized behind substantive sibling tools in a settled multi-tool batch. */
  isBackgroundHousekeepingTool?: (action: TTool) => boolean;
  /** Classifier folding consecutive settled routine or `view_image` rounds into a single expandable row. */
  classifyFoldableRoundAction?: (action: TTool) => FoldableRoundActionKind | null;
  /** Optional inline preview rendered underneath a collapsed `round-fold` summary (e.g. viewed image strip). */
  renderRoundFoldPreview?: (
    actions: TTool[],
    controls: { expand: () => void },
  ) => ReactNode;
  /** When thinkingDisplay === 'hidden', omit reasoning and merge adjacent tool groups. Default true. */
  compactHiddenProcess?: boolean;
  emptyFallback?: ReactNode;
  streamingHint?: ReactNode;
  processFooter?: ReactNode;
  renderTools: (actions: TTool[], index: number) => ReactNode;
  renderIntermediateText: (
    block: Extract<ProcessTimelineBlock<TTool>, { type: 'text' }>,
    isLiveLast: boolean,
    index: number,
  ) => ReactNode;
  renderAnswer: (
    block: Extract<ProcessTimelineBlock<TTool>, { type: 'text' }>,
    isLast: boolean,
    index: number,
  ) => ReactNode;
}

export function TurnProcessTimeline<TTool = unknown>({
  blocks,
  isStreaming,
  turnFailed = false,
  startedAtMs,
  durationMs,
  thinkingDisplay: thinkingDisplayProp,
  showThinkingContent: showThinkingContentProp,
  collapseWhenFinished = true,
  collapsePriorStages = collapseWhenFinished,
  isToolRunning,
  isInteractiveRunningTool,
  isTrailingHousekeepingTool,
  isBackgroundHousekeepingTool,
  classifyFoldableRoundAction,
  renderRoundFoldPreview,
  compactHiddenProcess = true,
  emptyFallback,
  streamingHint,
  processFooter,
  renderTools,
  renderIntermediateText,
  renderAnswer,
}: TurnProcessTimelineProps<TTool>) {
  const preference = useThinkingDisplay();
  const thinkingDisplay = resolveThinkingDisplay(
    preference,
    thinkingDisplayProp,
    showThinkingContentProp,
  );
  const showFullThinking = thinkingDisplay === 'full';
  const hideThinking = thinkingDisplay === 'hidden';
  const { process, answer } = splitTurnProcess(blocks, {
    finalize: !isStreaming,
    isTrailingHousekeepingTool,
  });
  const visibleProcess = compactProcessBlocks(process, {
    hideThinking: hideThinking && compactHiddenProcess,
  });

  const defaultOpen = isStreaming
    ? thinkingDisplay !== 'hidden'
    : showFullThinking && !collapseWhenFinished;
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [historyOpenByKey, setHistoryOpenByKey] = useState<Record<string, boolean>>({});
  const open = userOpen ?? defaultOpen;
  useEffect(() => {
    setUserOpen(null);
    setHistoryOpenByKey({});
  }, [isStreaming]);

  const now = useLiveNow(isStreaming);
  const streamClockRef = useRef<number | undefined>(undefined);
  if (isStreaming) {
    streamClockRef.current ??= startedAtMs ?? now;
  } else {
    streamClockRef.current = undefined;
  }
  const liveElapsedMs = isStreaming
    ? Math.max(0, now - (startedAtMs ?? streamClockRef.current ?? now))
    : undefined;
  const lastLiveElapsedRef = useRef<number | undefined>(undefined);
  if (isStreaming && liveElapsedMs != null) {
    lastLiveElapsedRef.current = liveElapsedMs;
  }
  const elapsedMs = isStreaming
    ? liveElapsedMs
    : durationMs ?? lastLiveElapsedRef.current;

  const lastProcess = visibleProcess[visibleProcess.length - 1];
  const lastIsReasoning = lastProcess?.type === 'reasoning' && !lastProcess.sealed;
  const reasoningDurationsRef = useRef<number[]>([]);
  const reasoningClockRef = useRef<{ index: number; startedAt: number } | null>(null);
  if (isStreaming && lastIsReasoning) {
    const index = visibleProcess.length - 1;
    if (reasoningClockRef.current?.index !== index) {
      const prev = reasoningClockRef.current;
      if (prev) {
        reasoningDurationsRef.current[prev.index] = Math.max(0, now - prev.startedAt);
      }
      reasoningClockRef.current = { index, startedAt: now };
    }
  } else if (reasoningClockRef.current) {
    const prev = reasoningClockRef.current;
    reasoningDurationsRef.current[prev.index] = Math.max(0, now - prev.startedAt);
    reasoningClockRef.current = null;
  }
  const thinkingElapsedByIndex = visibleProcess.map((block, index) => {
    if (block.type !== 'reasoning') return undefined;
    if (
      isStreaming &&
      lastIsReasoning &&
      index === visibleProcess.length - 1 &&
      reasoningClockRef.current
    ) {
      return Math.max(0, now - reasoningClockRef.current.startedAt);
    }
    return reasoningDurationsRef.current[index];
  });

  if (blocks.length === 0) return <>{emptyFallback}</>;

  const showToggle =
    process.length > 0 &&
    (isStreaming || visibleProcess.length > 0 || !hideThinking || Boolean(processFooter));
  const showProcess = !showToggle || open;
  const showStreamingHint =
    Boolean(streamingHint) && isStreaming && answer.length === 0 && !showToggle;
  const processIsLive = isStreaming && answer.length === 0;
  const lastVisibleIndex = visibleProcess.length - 1;

  const stageSegments = collapsePriorStages
    ? partitionProcessSegments(visibleProcess, {
        isToolRunning,
        isInteractiveRunningTool,
        isBackgroundHousekeepingTool,
      })
    : null;

  const renderProcessEntry = (entry: IndexedProcessBlock<TTool>, keyPrefix = ''): ReactNode => {
    const { block, index } = entry;
    const isLast = index === lastVisibleIndex;
    if (block.type === 'reasoning') {
      const isLive = processIsLive && isLast && !block.sealed;
      const elapsed =
        thinkingElapsedByIndex[index] ??
        block.durationMs ??
        (isLive ? undefined : estimateReasoningDurationMs(block.content));
      return (
        <ThinkingFold
          key={`${keyPrefix}reasoning-${index}`}
          content={block.content}
          label={thinkingFoldLabel({
            content: block.content,
            isLive,
            elapsedMs: elapsed,
          })}
          showCursor={isLive}
          mode={thinkingDisplay}
          defaultOpen={isLive || !collapseWhenFinished}
        />
      );
    }
    if (block.type === 'tools') {
      return (
        <div key={`${keyPrefix}tools-${index}`} data-testid="turn-tools">
          {renderTools(block.actions, index)}
        </div>
      );
    }
    return (
      <div key={`${keyPrefix}text-${index}`} data-testid="turn-response">
        {renderIntermediateText(block, processIsLive && isLast && !block.sealed, index)}
      </div>
    );
  };

  const liveReasoningIndex = processIsLive && lastIsReasoning ? lastVisibleIndex : undefined;
  const renderProcessEntries = (
    entries: ReadonlyArray<IndexedProcessBlock<TTool>>,
    keyPrefix = '',
  ): ReactNode => {
    const segments = groupProcessEntries(entries, {
      classifyAction: collapseWhenFinished ? classifyFoldableRoundAction : undefined,
      liveReasoningIndex,
    });
    return segments.map((segment) => {
      if (segment.kind === 'round-fold') {
        const foldedActions = renderRoundFoldPreview
          ? segment.entries.flatMap((entry) =>
              entry.block.type === 'tools' ? entry.block.actions : [],
            )
          : [];
        return (
          <ProcessRoundsFold
            key={`${keyPrefix}round-fold-${segment.firstIndex}`}
            summary={segment.summary}
            isSearchOnly={segment.isSearchOnly}
            collapsedPreview={
              renderRoundFoldPreview && foldedActions.length > 0
                ? (controls) => renderRoundFoldPreview(foldedActions, controls)
                : undefined
            }
          >
            {segment.entries.map((entry) =>
              renderProcessEntry(entry, `${keyPrefix}round-${segment.firstIndex}-`),
            )}
          </ProcessRoundsFold>
        );
      }
      return renderProcessEntry(segment.entry, keyPrefix);
    });
  };

  return (
    <div className="space-y-1" data-turn-timeline>
      <div data-message-section="process" data-testid="turn-process-section">
        {showToggle && (
        <button
          type="button"
          onClick={() => {
            const nextOpen = !open;
            setUserOpen(nextOpen);
            if (!nextOpen) setHistoryOpenByKey({});
          }}
          className="inline-flex max-w-full cursor-pointer items-center gap-1 py-0.5 text-left text-xs text-agent-muted-foreground transition-colors hover:text-agent-foreground"
          aria-expanded={open}
          data-turn-process=""
          data-testid="turn-process-toggle"
          data-open={open || undefined}
        >
          {open ? (
            <LuChevronDown className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <LuChevronRight className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="min-w-0 truncate">
            {processStatusLabel({
              process: visibleProcess,
              isStreaming,
              elapsedMs,
              hideThinking,
              turnFailed,
            })}
          </span>
        </button>
      )}
      {showProcess && (visibleProcess.length > 0 || Boolean(processFooter)) && (
        <div
          className={
            showToggle
              ? 'ml-1.5 space-y-1 border-l border-agent-border/60 pl-3'
              : 'space-y-1.5'
          }
        >
          {stageSegments
            ? stageSegments.map((segment) => {
                if (segment.kind === 'history-fold') {
                  const isFoldOpen = Boolean(historyOpenByKey[segment.key]);
                  return (
                    <StreamingHistoryFold
                      key={`history-fold-${segment.key}`}
                      label={completedHistoryLabel(
                        segment.entries.map((entry) => entry.block),
                        { showFailedCount: turnFailed },
                      )}
                      open={isFoldOpen}
                      onToggle={() =>
                        setHistoryOpenByKey((prev) => ({
                          ...prev,
                          [segment.key]: !prev[segment.key],
                        }))
                      }
                    >
                      {renderProcessEntries(segment.entries, `history-${segment.key}-`)}
                    </StreamingHistoryFold>
                  );
                }
                return renderProcessEntry(segment.entry, 'stage-');
              })
            : renderProcessEntries(
                visibleProcess.map((block, index) => ({ block, index })),
              )}
          {processFooter}
        </div>
      )}
        {showStreamingHint ? streamingHint : null}
      </div>
      <div data-message-section="answer" data-testid="turn-answer-section">
        {answer.map((block, index) => (
          <Fragment key={`answer-${index}`}>
            {renderAnswer(block, index === answer.length - 1, index)}
          </Fragment>
        ))}
      </div>
    </div>
  );
}

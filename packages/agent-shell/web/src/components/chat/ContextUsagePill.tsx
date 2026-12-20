import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '@/i18n';
import { hasHostBridge } from '@/lib/host-bridge';
import {
  compactChat,
  getChatContextStatus,
  type ChatContextStatus,
  type CompactChatOptions,
  type CompactChatResult,
} from '@/lib/local-api';

export interface ContextUsagePillProps {
  chatId: string;
  messageCount: number;
  isStreaming: boolean;
  /** Optional latest in-memory turn usage (note: `promptTokens` is cumulative across rounds). */
  livePromptTokens?: number;
  liveCachedPromptTokens?: number;
  onCompacted?: (result: CompactChatResult) => void;
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ContextRing({ ratio }: { ratio: number }) {
  const clamped = Math.max(0, Math.min(1, ratio));
  const radius = 4.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clamped);
  return (
    <svg
      viewBox="0 0 12 12"
      aria-hidden="true"
      className="h-3 w-3 shrink-0 -rotate-90"
    >
      <circle
        cx="6"
        cy="6"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        className="opacity-25"
      />
      <circle
        cx="6"
        cy="6"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
      />
    </svg>
  );
}

export function ContextUsagePill({
  chatId,
  messageCount,
  isStreaming,
  livePromptTokens,
  liveCachedPromptTokens,
  onCompacted,
}: ContextUsagePillProps) {
  const [status, setStatus] = useState<ChatContextStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [focus, setFocus] = useState('');
  const [compacting, setCompacting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const refreshStatus = useCallback(async () => {
    if (!chatId || !hasHostBridge()) return;
    try {
      const next = await getChatContextStatus(chatId);
      setStatus(next);
    } catch {
      // Ignore transient status fetch errors so composer toolbar never flickers.
    }
  }, [chatId]);

  useEffect(() => {
    if (messageCount === 0) {
      setStatus(null);
      return;
    }
    if (!isStreaming) {
      void refreshStatus();
    }
  }, [chatId, messageCount, isStreaming, refreshStatus]);

  useEffect(() => {
    if (!open) return;
    void refreshStatus();
    const handlePointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        containerRef.current?.contains(event.target)
      ) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener('pointerdown', handlePointerDown);
    return () => window.removeEventListener('pointerdown', handlePointerDown);
  }, [open, refreshStatus]);

  if (!hasHostBridge() || messageCount === 0 || !status) {
    return null;
  }

  const maxTokens = status.maxContextTokens || 131_072;
  // Always use single-window `estimatedTokens` from `context-status`.
  // `livePromptTokens` / `status.promptTokens` come from `TurnUsage.promptTokens`,
  // which sums prompt tokens across every tool-loop round in the turn (e.g. 4.6M).
  const estTokens = Math.max(0, status.estimatedTokens ?? 0);
  const maxBytes = status.maxRequestBytes || 4_194_304;
  const estBytes = Math.max(0, status.estimatedBytes ?? 0);
  const rawPromptTokens = livePromptTokens ?? status.promptTokens ?? 0;
  const cachedTokens = liveCachedPromptTokens ?? status.cachedPromptTokens ?? 0;
  const cacheDenominator =
    rawPromptTokens > maxTokens
      ? cachedTokens > estTokens
        ? rawPromptTokens
        : Math.max(estTokens, cachedTokens)
      : rawPromptTokens;
  const cacheHitPct =
    cacheDenominator > 0 && cachedTokens <= cacheDenominator
      ? Math.min(100, Math.round((cachedTokens / cacheDenominator) * 100))
      : null;

  const tokenRatio = maxTokens > 0 ? Math.min(1, estTokens / maxTokens) : 0;
  const byteRatio = maxBytes > 0 ? Math.min(1, estBytes / maxBytes) : 0;
  const isByteDominant = byteRatio > tokenRatio;
  const dominantRatio = isByteDominant ? byteRatio : tokenRatio;
  const rawPct = Math.round(dominantRatio * 100);
  const dominantPct = estTokens > 0 || estBytes > 0 ? Math.max(1, rawPct) : 0;
  const isElevated = dominantRatio >= 0.7;
  const isQuietLow = dominantRatio < 0.5;
  const showByteDominantHint = isByteDominant && byteRatio - tokenRatio >= 0.25;
  const dominantSummary = isByteDominant
    ? formatMegabytes(estBytes)
    : formatCompactCount(estTokens);
  const tooltipDetail = isByteDominant
    ? `${formatCompactCount(estTokens)} / ${formatCompactCount(maxTokens)} · ${formatMegabytes(estBytes)} / ${formatMegabytes(maxBytes)}`
    : `${formatCompactCount(estTokens)} / ${formatCompactCount(maxTokens)}`;

  const toneClass =
    dominantRatio >= 0.85
      ? 'border-red-500/40 bg-red-500/10 px-2 text-red-600 dark:text-red-400'
      : isElevated
        ? 'border-amber-500/40 bg-amber-500/10 px-2 text-amber-600 dark:text-amber-400'
        : isQuietLow
          ? 'border-transparent bg-transparent px-1 text-agent-muted-foreground/75 hover:bg-agent-foreground/5 hover:text-agent-foreground'
          : 'border-transparent bg-transparent px-1.5 text-agent-muted-foreground/80 hover:bg-agent-foreground/5 hover:text-agent-foreground';

  const barColor =
    dominantRatio >= 0.85
      ? 'bg-red-500'
      : isElevated
        ? 'bg-amber-500'
        : 'bg-agent-primary';

  const handleCompactNow = async () => {
    if (compacting) return;
    setCompacting(true);
    setFeedback(null);
    try {
      const opts: CompactChatOptions = {};
      if (focus.trim()) opts.focus = focus.trim();
      const res = await compactChat(chatId, opts);
      setFocus('');
      await refreshStatus();
      if (res.queuedOnActiveTurn) {
        setFeedback(t('Compaction queued for the next step.'));
      } else if (res.compacted > 0) {
        setFeedback(t('Compacted {count} earlier messages.', { count: res.compacted }));
        onCompacted?.(res);
      } else {
        setFeedback(t('Context is already compact.'));
      }
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setCompacting(false);
    }
  };

  return (
    <div ref={containerRef} className="relative inline-flex shrink-0 items-center">
      <button
        type="button"
        data-testid="context-usage-pill"
        onClick={() => setOpen((prev) => !prev)}
        aria-label={`${t('Context window and payload usage')} (${dominantPct}%)`}
        title={`${t('Context window and payload usage')} (${tooltipDetail})`}
        className={`inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border text-[0.6875rem] leading-none tabular-nums transition-colors ${toneClass}`}
      >
        <ContextRing ratio={dominantRatio} />
        {!isQuietLow && (
          <span className="whitespace-nowrap">
            {isElevated && <span className="@max-[540px]:hidden">{dominantSummary} · </span>}
            {dominantPct}%
          </span>
        )}
      </button>

      {open && (
        <div
          data-testid="context-usage-popover"
          className="absolute bottom-full right-0 z-50 mb-2 w-72 max-w-[calc(100cqw-1rem)] rounded-agent-lg border border-agent-border bg-agent-canvas p-3 text-xs shadow-lg"
        >
          <div className="font-medium text-agent-foreground">
            {t('Context budget')}
          </div>

          <div className="mt-2 space-y-2">
            <div>
              <div className="flex items-center justify-between text-[0.6875rem] text-agent-muted-foreground">
                <span>{t('Token window')}</span>
                <span>
                  {formatCompactCount(estTokens)} / {formatCompactCount(maxTokens)} (
                  {Math.round(tokenRatio * 100)}%)
                </span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-agent-muted">
                <div
                  className={`h-full transition-all ${barColor}`}
                  style={{ width: `${Math.max(2, Math.round(tokenRatio * 100))}%` }}
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between text-[0.6875rem] text-agent-muted-foreground">
                <span>{t('Request body')}</span>
                <span>
                  {formatMegabytes(estBytes)} / {formatMegabytes(maxBytes)} (
                  {Math.round(byteRatio * 100)}%)
                </span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-agent-muted">
                <div
                  className={`h-full transition-all ${barColor}`}
                  style={{ width: `${Math.max(2, Math.round(byteRatio * 100))}%` }}
                />
              </div>
              {showByteDominantHint && (
                <div
                  data-testid="context-byte-dominant-hint"
                  className="mt-1 text-[0.6875rem] text-agent-muted-foreground"
                >
                  {t('Primarily used by embedded images or attachments.')}
                </div>
              )}
            </div>

            {cacheHitPct !== null && (
              <div className="flex items-center justify-between text-[0.6875rem] text-agent-muted-foreground">
                <span>{t('Prompt cache hit')}</span>
                <span>{cacheHitPct}%</span>
              </div>
            )}

            {(status?.compactionCount ?? 0) > 0 && (
              <div className="text-[0.6875rem] text-agent-muted-foreground">
                {t('Auto-compacted {count} times in this chat', {
                  count: status?.compactionCount ?? 0,
                })}
              </div>
            )}
          </div>

          <div className="mt-3 border-t border-agent-border/60 pt-2.5">
            <label className="block text-[0.6875rem] text-agent-muted-foreground">
              {t('Keep specific details (optional)')}
            </label>
            <input
              type="text"
              data-testid="compact-focus-input"
              value={focus}
              onChange={(e) => setFocus(e.target.value)}
              placeholder={t('e.g. SQL schema and error codes')}
              className="mt-1 w-full rounded-agent-md border border-agent-border bg-agent-card px-2 py-1 text-xs text-agent-foreground placeholder:text-agent-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-agent-primary"
            />
            <button
              type="button"
              data-testid="compact-now-btn"
              disabled={compacting}
              onClick={() => void handleCompactNow()}
              className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-agent-md bg-agent-primary px-2.5 py-1.5 text-xs font-medium text-agent-primary-foreground transition hover:bg-agent-primary/90 disabled:opacity-50"
            >
              {compacting ? t('Compacting context…') : t('Compact context now')}
            </button>
            {feedback && (
              <div
                role="status"
                data-testid="compact-feedback"
                className="mt-1.5 text-[0.6875rem] text-agent-muted-foreground"
              >
                {feedback}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * `<ToolExecutionCard />`
 *
 * Unified renderer for a single tool / action invocation: one compact row per
 * call with status, duration, optional structured badge, and expandable
 * details. Supports custom `renderBody` / `renderArgs` / `renderOutput` slots
 * and localized `labels`.
 */
import * as React from 'react';
import type { ToolExecutionPayload } from '@steerable/agent-protocol';
import {
  CheckIcon,
  LoaderIcon,
  AlertIcon,
  ZapIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  PlayIcon,
  StopIcon,
} from './icons.js';

type Status = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface ToolExecutionCardLabels {
  pending: string;
  running: string;
  succeeded: string;
  failed: string;
  cancelled: string;
  expandDetails: string;
  collapseDetails: string;
  input: string;
  output: string;
  error: string;
}

export const DEFAULT_TOOL_EXECUTION_LABELS: ToolExecutionCardLabels = {
  pending: 'Pending',
  running: 'Running',
  succeeded: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  expandDetails: 'Expand details',
  collapseDetails: 'Collapse details',
  input: 'Input',
  output: 'Output',
  error: 'Error',
};

function formatToolDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 10_000) return `${(Math.round(ms / 100) / 10).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}

const STATUS_TONE: Record<Status, string> = {
  pending: 'text-[var(--agent-muted-foreground,#4b5563)]',
  running: 'text-amber-700',
  succeeded: 'text-emerald-700',
  failed: 'text-rose-700',
  cancelled: 'text-[var(--agent-muted-foreground,#4b5563)]',
};

export type ToolExecutionCardVariant = 'card' | 'embedded' | 'ghost';

export interface ToolExecutionCardProps {
  payload: ToolExecutionPayload;
  className?: string;
  defaultExpanded?: boolean;
  /** Replaces the default zap icon before the tool name. */
  lead?: React.ReactNode;
  /** Header title; defaults to `payload.name`. */
  label?: string;
  /** Structured inline badge rendered between `label` and `payload.summary` (e.g. sandbox posture). */
  badge?: React.ReactNode;
  /** Typography override for `payload.summary` (e.g. `font-mono text-[0.6875rem]`). */
  summaryClassName?: string;
  /** Native tooltip for untruncated single-line summary; defaults to `payload.summary`. */
  summaryTitle?: string;
  /**
   * Visual container style:
   * - `'card'` (default): standalone rounded bordered card
   * - `'embedded'`: stacked row inside a bordered container (`border-t`, `first:border-t-0`)
   * - `'ghost'`: Codex-style borderless tree row with left-indented detail rail
   */
  variant?: ToolExecutionCardVariant;
  /** Render as a borderless stacked list row with top divider instead of a standalone rounded card. */
  embedded?: boolean;
  /** Visually hide the succeeded word ("Completed") while keeping check icon, sr-only status, and duration. */
  compactStatus?: boolean;
  /**
   * Visually hide both the check icon and fast duration when `status === 'succeeded'`
   * (keeping `.sr-only` status text and rendering `note` when provided).
   */
  quietSuccess?: boolean;
  /** Inline semantic metadata rendered right before the status cluster (e.g. `+18 -5`, `92 lines`). */
  trailingMeta?: React.ReactNode;
  /** Localized copy overrides; defaults to English source strings. */
  labels?: Partial<ToolExecutionCardLabels>;
  /** Full custom body renderer when expanded; overrides default Input/Output/Error sections. */
  renderBody?: (payload: ToolExecutionPayload) => React.ReactNode;
  /** Compact inline preview rendered directly below the header row while collapsed (e.g. viewed image thumbnail). */
  collapsedPreview?: (controls: { expand: () => void }) => React.ReactNode;
  renderArgs?: (args: unknown) => React.ReactNode;
  renderOutput?: (output: unknown) => React.ReactNode;
  /** Header body click (when set, renders a split left-chevron button + right-activate button). */
  onActivate?: () => void;
  activateTitle?: string;
  /** Short status suffix, such as a session-allow mark or slow-call duration. */
  note?: string;
}

function StatusIcon({ status }: { status: Status }) {
  const cls = STATUS_TONE[status];
  switch (status) {
    case 'running':
      return <LoaderIcon size={12} className={cls} />;
    case 'succeeded':
      return <CheckIcon size={12} className={cls} />;
    case 'failed':
      return <AlertIcon size={12} className={cls} />;
    case 'cancelled':
      return <StopIcon size={12} className={cls} />;
    default:
      return <PlayIcon size={12} className={cls} />;
  }
}

function defaultRender(value: unknown): React.ReactNode {
  if (value === undefined || value === null) return null;
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return (
    <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded bg-[var(--agent-muted,#f3f4f6)] px-2 py-1.5 text-[0.6875rem] text-[var(--agent-foreground,#111827)]">
      {text}
    </pre>
  );
}

const INTERACTIVE_BUTTON =
  'cursor-pointer transition-colors hover:bg-[var(--agent-muted,#f3f4f6)]/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--agent-accent,#2563eb)]';

export const ToolExecutionCard: React.FC<ToolExecutionCardProps> = ({
  payload,
  className,
  defaultExpanded = false,
  lead,
  label,
  badge,
  summaryClassName,
  summaryTitle,
  variant,
  embedded = false,
  compactStatus = false,
  quietSuccess = false,
  trailingMeta,
  labels,
  renderBody,
  collapsedPreview,
  renderArgs,
  renderOutput,
  onActivate,
  activateTitle,
  note,
}) => {
  const resolvedVariant: ToolExecutionCardVariant = variant ?? (embedded ? 'embedded' : 'card');
  const isGhost = resolvedVariant === 'ghost';
  const expandable = payload.expandable !== false;
  const [expanded, setExpanded] = React.useState(defaultExpanded);
  const status = (payload.status ?? 'pending') as Status;
  const title = label ?? payload.name;
  const duration = typeof payload.durationMs === 'number' ? formatToolDuration(payload.durationMs) : '';
  const mergedLabels = labels
    ? { ...DEFAULT_TOOL_EXECUTION_LABELS, ...labels }
    : DEFAULT_TOOL_EXECUTION_LABELS;
  const hasSummary = Boolean(payload.summary);
  const resolvedSummaryTitle = summaryTitle ?? (payload.summary ? payload.summary : undefined);
  const isQuietSucceeded = quietSuccess && status === 'succeeded';
  const hideStatusWord = (compactStatus || quietSuccess) && status === 'succeeded';
  const statusLabel = mergedLabels[status];
  const titleText = typeof title === 'string' ? title.trim() : '';
  const titleAlreadyHasStatus =
    titleText.length > 0 &&
    (titleText.includes(statusLabel) || /\bdone$/i.test(titleText));
  const hasTrailingMeta = trailingMeta !== undefined && trailingMeta !== null && trailingMeta !== false;
  const buttonInteractiveClass = isGhost ? `${INTERACTIVE_BUTTON} rounded-md` : INTERACTIVE_BUTTON;
  const rowHorizontalPad = isGhost ? 'pl-1.5 pr-2' : 'pl-2.5 pr-2.5';

  const bodyCells = (
    <>
      {lead !== undefined ? (
        lead
      ) : (
        <ZapIcon size={12} className="shrink-0 text-[var(--agent-muted-foreground,#4b5563)]" />
      )}
      <span
        className={`shrink-0 font-medium ${
          hasSummary
            ? 'text-[var(--agent-muted-foreground,#4b5563)]'
            : 'text-[var(--agent-foreground,#111827)]'
        }`}
      >
        {title}
      </span>
      {badge}
      {payload.summary && (
        <span
          className={`min-w-0 flex-1 truncate ${
            summaryClassName ?? 'text-[var(--agent-foreground,#111827)]'
          }`}
          title={resolvedSummaryTitle}
        >
          {payload.summary}
        </span>
      )}
      {hasTrailingMeta ? (
        <span
          className={`${hasSummary ? '' : 'ml-auto '}inline-flex shrink-0 items-center whitespace-nowrap`}
        >
          {trailingMeta}
        </span>
      ) : null}
      {isQuietSucceeded && !note ? (
        titleAlreadyHasStatus ? null : <span className="sr-only">{mergedLabels.succeeded}</span>
      ) : (
        <span
          className={`${
            hasSummary || hasTrailingMeta ? '' : 'ml-auto '
          }inline-flex shrink-0 items-center gap-1 whitespace-nowrap`}
        >
          {!isQuietSucceeded && <StatusIcon status={status} />}
          {!(hideStatusWord && titleAlreadyHasStatus) && (
            <span className={hideStatusWord ? 'sr-only' : STATUS_TONE[status]}>
              {statusLabel}
            </span>
          )}
          {!isQuietSucceeded && duration && (
            <span className="tabular-nums text-[var(--agent-muted-foreground,#4b5563)]">
              {hideStatusWord ? duration : `· ${duration}`}
            </span>
          )}
          {note && (
            <span className="tabular-nums text-[var(--agent-muted-foreground,#4b5563)]">
              {note}
            </span>
          )}
        </span>
      )}
    </>
  );

  const surfaceClass =
    resolvedVariant === 'ghost'
      ? ''
      : resolvedVariant === 'embedded'
        ? 'border-0 border-t border-[var(--agent-border,#e5e7eb)] first:border-t-0 bg-[var(--agent-card-bg,#fff)]'
        : 'rounded-lg border border-[var(--agent-border,#e5e7eb)] bg-[var(--agent-card-bg,#fff)]';

  const detailsClass = isGhost
    ? 'ml-3.5 mt-1 mb-1.5 space-y-1.5 border-l border-[var(--agent-border,#e5e7eb)] pl-2.5 py-0.5'
    : 'space-y-1.5 border-t border-[var(--agent-border,#e5e7eb)] px-2.5 py-2';

  return (
    <div
      className={['steerable-tool-execution text-xs', surfaceClass, className]
        .filter(Boolean)
        .join(' ')}
      data-variant={resolvedVariant}
    >
      <div className="flex w-full items-stretch">
        {onActivate ? (
          <>
            {expandable && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className={`flex shrink-0 items-center text-[var(--agent-muted-foreground,#4b5563)] ${buttonInteractiveClass}`}
                aria-expanded={expanded}
                aria-label={expanded ? mergedLabels.collapseDetails : mergedLabels.expandDetails}
              >
                {/* WKWebView ignores horizontal padding on a flex button. */}
                <span className={`flex items-center py-1 ${isGhost ? 'px-1.5' : 'px-2.5'}`}>
                  {expanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={onActivate}
              className={`flex min-w-0 flex-1 text-left ${buttonInteractiveClass}`}
              aria-label={activateTitle}
              title={activateTitle}
              data-testid="tool-activate"
            >
              <span
                className={`flex min-w-0 flex-1 items-center gap-1.5 py-1 ${
                  isGhost ? 'pr-2' : 'pr-2.5'
                } ${expandable ? '' : isGhost ? 'pl-1.5' : 'pl-2.5'}`}
              >
                {bodyCells}
              </span>
            </button>
          </>
        ) : expandable ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className={`flex min-w-0 flex-1 text-left ${buttonInteractiveClass}`}
            aria-expanded={expanded}
          >
            {/* WKWebView ignores horizontal padding on a flex button; keep horizontal padding on the inner span. */}
            <span className={`flex min-w-0 flex-1 items-center gap-1.5 py-1 ${rowHorizontalPad}`}>
              <span
                className="flex shrink-0 items-center text-[var(--agent-muted-foreground,#4b5563)]"
                aria-hidden
              >
                {expanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
              </span>
              {bodyCells}
            </span>
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 text-left">
            <span className={`flex min-w-0 flex-1 items-center gap-1.5 py-1 ${rowHorizontalPad}`}>
              {bodyCells}
            </span>
          </div>
        )}
      </div>
      {expandable && !expanded && collapsedPreview
        ? collapsedPreview({ expand: () => setExpanded(true) })
        : null}
      {expandable && expanded && (
        <div className={detailsClass}>
          {renderBody ? (
            renderBody(payload)
          ) : (
            <>
              {payload.args !== undefined && (
                <section>
                  <div className="mb-1 text-[0.625rem] uppercase tracking-wider text-[var(--agent-muted-foreground,#4b5563)]">
                    {mergedLabels.input}
                  </div>
                  {renderArgs ? renderArgs(payload.args) : defaultRender(payload.args)}
                </section>
              )}
              {payload.output !== undefined && (
                <section>
                  <div className="mb-1 text-[0.625rem] uppercase tracking-wider text-[var(--agent-muted-foreground,#4b5563)]">
                    {mergedLabels.output}
                  </div>
                  {renderOutput ? renderOutput(payload.output) : defaultRender(payload.output)}
                </section>
              )}
              {payload.error && (
                <section>
                  <div className="mb-1 text-[0.625rem] uppercase tracking-wider text-rose-700">
                    {mergedLabels.error}
                  </div>
                  <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded bg-rose-50/60 px-2 py-1.5 text-[0.6875rem] text-rose-700">
                    {payload.error}
                  </pre>
                </section>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default ToolExecutionCard;

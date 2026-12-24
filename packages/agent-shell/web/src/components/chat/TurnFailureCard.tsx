import { useEffect, useId, useRef, useState } from 'react';
import { LuChevronDown, LuChevronUp, LuCopy, LuTriangleAlert, LuX } from 'react-icons/lu';
import { t } from '@/i18n';
import {
  failurePresentation,
  type FailureAction,
  type TurnFailureDetail,
} from './turn-failure';

/**
 * TurnFailureCard — what a failed turn shows in place of an answer.
 *
 * Two layers, chosen by who reads them. The headline and one sentence say
 * what happened and what to do next; nobody needs `SSLEOFError` to press
 * Continue. The details drawer holds the classified cause, provider/model,
 * round, retry count, completion evidence booleans, hop, and trace id —
 * accessible via keyboard (`role="dialog"`, `aria-modal="true"`, Escape closes
 * and restores focus to the trigger button).
 */

export interface TurnFailureActionHandler {
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  hint?: string;
}

export interface TurnFailureCardProps {
  /** Classified detail, when the backend recorded one. */
  detail?: TurnFailureDetail;
  /** Raw failure text, always present; the details layer's main content. */
  reason: string;
  /** Tool calls that already completed in this turn. */
  completedSteps?: number;
  /** ISO timestamp of the failed turn, for the details layer. */
  happenedAt?: string;
  /** Trace id, for the details layer and the copied report. */
  traceId?: string;
  /** Renders the action buttons this build can perform. */
  action?: (action: FailureAction) => TurnFailureActionHandler | null;
}

function isAlertFailureKind(kind: string | undefined): boolean {
  return (
    kind === 'auth' ||
    kind === 'transport' ||
    kind === 'tool_execution' ||
    kind === 'server'
  );
}

/** Details-layer field label/value pair. */
function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-agent-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

export function TurnFailureCard({
  detail,
  reason,
  completedSteps = 0,
  happenedAt,
  traceId,
  action,
}: TurnFailureCardProps) {
  const [open, setOpen] = useState(false);
  const baseId = useId();
  const dialogId = `${baseId}-diag`;
  const dialogTitleId = `${baseId}-diag-title`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const closeDetails = () => {
    setOpen(false);
    queueMicrotask(() => {
      triggerRef.current?.focus();
    });
  };

  useEffect(() => {
    if (!open) return;
    const target = closeRef.current ?? dialogRef.current;
    target?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeDetails();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open]);

  const canContinue =
    action !== undefined &&
    (action({ kind: 'retry' }) !== null ||
      action({ kind: 'compact-and-retry' }) !== null);
  const presentation = failurePresentation(detail, {
    completedSteps,
    canContinue,
  });
  const actions = [presentation.primary, ...presentation.secondary]
    .map((entry) => ({ entry, handler: action?.(entry) ?? null }))
    .filter((row): row is { entry: FailureAction; handler: TurnFailureActionHandler } =>
      row.handler !== null,
    );
  const modelDisplay = [detail?.provider, detail?.model].filter(Boolean).join(' / ');
  const roundValue = detail?.originalRound ?? detail?.round;
  const finishReason = detail?.finishReason ?? detail?.evidence?.finishReason;
  const evidence = detail?.evidence;

  return (
    <div
      role={isAlertFailureKind(detail?.kind) ? 'alert' : 'status'}
      className="rounded-agent-lg border border-agent-destructive/40 bg-agent-destructive/5 px-2.5 py-2 text-xs leading-relaxed shadow-sm"
      data-testid="turn-failure"
      data-failure-kind={detail?.kind ?? 'unknown'}
    >
      <div className="flex items-start gap-2 font-medium text-agent-destructive">
        <LuTriangleAlert className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
        <span>{presentation.title}</span>
      </div>
      <p className="mt-1 ml-5 text-agent-foreground/90">{presentation.body}</p>
      <div className="mt-2 ml-5 flex flex-wrap items-center gap-2">
        {actions.map(({ entry, handler }, index) => (
          <button
            key={entry.kind}
            type="button"
            disabled={handler.disabled}
            aria-busy={handler.busy ? 'true' : undefined}
            title={handler.hint}
            onClick={handler.onClick}
            className={
              index === 0
                ? 'rounded-agent-md bg-agent-primary px-3 py-1 text-xs font-medium text-agent-primary-foreground transition hover:bg-agent-primary/90 disabled:opacity-50'
                : 'rounded-agent-md border border-agent-border bg-agent-card px-3 py-1 text-xs text-agent-foreground transition hover:bg-agent-muted disabled:opacity-50'
            }
            data-action={entry.kind}
          >
            {actionLabel(entry)}
          </button>
        ))}
        <button
          ref={triggerRef}
          type="button"
          onClick={() => {
            if (open) closeDetails();
            else setOpen(true);
          }}
          className="inline-flex items-center gap-0.5 rounded px-1 text-agent-muted-foreground hover:text-agent-foreground"
          aria-expanded={open}
          aria-controls={dialogId}
          data-action="details"
        >
          {open ? t('Hide details') : t('Details')}
          {open ? <LuChevronUp className="h-3 w-3" /> : <LuChevronDown className="h-3 w-3" />}
        </button>
      </div>
      {open && (
        <div
          ref={dialogRef}
          id={dialogId}
          role="dialog"
          aria-modal="true"
          aria-labelledby={dialogTitleId}
          tabIndex={-1}
          className="mt-2 ml-5 border-t border-agent-destructive/20 pt-2 outline-none"
          data-testid="turn-failure-details"
        >
          <div className="mb-1.5 flex items-center justify-between">
            <span id={dialogTitleId} className="font-medium text-agent-foreground">
              {t('Diagnostic details')}
            </span>
            <button
              ref={closeRef}
              type="button"
              onClick={closeDetails}
              aria-label={t('Close diagnostic details')}
              data-action="close-details"
              className="inline-flex items-center rounded p-0.5 text-agent-muted-foreground hover:bg-agent-muted hover:text-agent-foreground"
            >
              <LuX className="h-3.5 w-3.5" />
            </button>
          </div>
          <dl className="grid grid-cols-[5.5rem_1fr] gap-x-3 gap-y-1">
            <DetailRow label={t('Category')}>
              {presentation.classified ? categoryLabel(detail?.kind) : t('Not classified')}
            </DetailRow>
            <DetailRow label={t('Cause')}>
              <span className="block">{causeSummary(detail, reason)}</span>
              {presentation.classified && reason !== causeSummary(detail, reason) ? (
                <code className="mt-0.5 block break-all font-mono text-[0.6875rem] text-agent-muted-foreground">
                  {reason}
                </code>
              ) : null}
            </DetailRow>
            {modelDisplay ? (
              <DetailRow label={t('Model')}>
                <span className="font-mono text-[0.6875rem]">{modelDisplay}</span>
              </DetailRow>
            ) : null}
            {roundValue !== undefined ? (
              <DetailRow label={t('Round')}>
                <span className="font-mono text-[0.6875rem]">{roundValue}</span>
              </DetailRow>
            ) : null}
            {detail?.retryCount !== undefined ? (
              <DetailRow label={t('Auto retries')}>
                <span>{detail.retryCount}</span>
              </DetailRow>
            ) : null}
            {evidence?.finalTextPresent !== undefined ? (
              <DetailRow label={t('Final text')}>
                {evidence.finalTextPresent ? t('Received') : t('None')}
              </DetailRow>
            ) : null}
            {evidence?.reasoningPresent !== undefined ? (
              <DetailRow label={t('Reasoning')}>
                {evidence.reasoningPresent ? t('Received') : t('None')}
              </DetailRow>
            ) : null}
            {evidence &&
            (evidence.toolCallsPresent !== undefined ||
              evidence.rawToolCallsPresent !== undefined ||
              evidence.normalizedToolCallsPresent !== undefined) ? (
              <DetailRow label={t('Tool calls')}>
                {evidence.rawToolCallsPresent && !evidence.normalizedToolCallsPresent
                  ? t('Raw received, dropped during normalization')
                  : evidence.normalizedToolCallsPresent || evidence.toolCallsPresent
                    ? t('Received')
                    : t('None')}
              </DetailRow>
            ) : null}
            {finishReason ? (
              <DetailRow label={t('Finish reason')}>
                <span className="font-mono text-[0.6875rem]">{finishReason}</span>
              </DetailRow>
            ) : null}
            {detail?.proxy || detail?.kind === 'transport' ? (
              <DetailRow label={t('Connection')}>
                {detail?.proxy
                  ? t('Through system proxy {proxy}', { proxy: detail.proxy })
                  : t('Direct')}
              </DetailRow>
            ) : null}
            {detail?.attempts ? (
              <DetailRow label={t('Retries')}>
                {t('{count} attempts', { count: detail.attempts })}
              </DetailRow>
            ) : null}
            {happenedAt ? (
              <DetailRow label={t('Time')}>
                <span className="font-mono text-[0.6875rem]">{happenedAt}</span>
              </DetailRow>
            ) : null}
            {traceId ? (
              <DetailRow label={t('Trace ID')}>
                <span className="font-mono text-[0.6875rem]">{traceId}</span>
              </DetailRow>
            ) : null}
          </dl>
          {traceId ? <CopyDiagnostics detail={detail} reason={reason} traceId={traceId} /> : null}
        </div>
      )}
    </div>
  );
}

/** Button text per action, so the card does not repeat the copy three times. */
function actionLabel(action: FailureAction): string {
  switch (action.kind) {
    case 'retry':
      return t('Continue');
    case 'compact-and-retry':
      return t('Compact context and continue');
    case 'network-diagnostics':
      return t('Network diagnostics');
    case 'open-model-settings':
      return t('Open model settings');
    case 'open-license-settings':
      return t('Manage license');
    case 'new-chat':
      return t('New chat');
  }
}

/** The details layer's one-line localized cause, or the raw text when unknown. */
function causeSummary(detail: TurnFailureDetail | undefined, reason: string): string {
  switch (detail?.kind) {
    case 'transport':
      return t('The connection to the model service dropped.');
    case 'auth':
      return t('The service rejected the credentials.');
    case 'rate_limit':
      return t('The service asked us to slow down.');
    case 'server':
      return t('The service reported its own failure.');
    case 'context_overflow':
      return t('The request exceeds the model window.');
    case 'license':
      return t('The system deployment license is expired or invalid.');
    case 'empty_model_turn':
      return t('The model produced no tool call and no final answer.');
    case 'provider_empty_stream':
      return t('The model service ended the response without usable output.');
    case 'provider_tool_call_normalization':
      return t('The provider emitted a raw tool call that failed normalization.');
    case 'tool_execution':
      return t('Repeated tool execution errors stopped the turn.');
    case 'invalid_request':
      return t('The service rejected the request.');
    default:
      return reason;
  }
}

function categoryLabel(kind: string | undefined): string {
  switch (kind) {
    case 'transport':
      return t('Network');
    case 'auth':
      return t('Credentials');
    case 'rate_limit':
      return t('Rate limit');
    case 'server':
      return t('Service error');
    case 'context_overflow':
      return t('Conversation too long');
    case 'license':
      return t('System license');
    case 'empty_model_turn':
      return t('Empty model turn');
    case 'provider_empty_stream':
      return t('Empty provider response');
    case 'provider_tool_call_normalization':
      return t('Tool call normalization failure');
    case 'tool_execution':
      return t('Tool execution error');
    case 'invalid_request':
      return t('Rejected request');
    default:
      return t('Not classified');
  }
}

/**
 * One-click report text. Everything a reader needs to reproduce the failure,
 * and nothing that identifies the user: the proxy address is already stripped
 * of credentials by the backend, and the API key never enters a failure.
 */
export function buildDiagnostics(input: {
  detail?: TurnFailureDetail;
  reason: string;
  traceId: string;
  version?: string;
}): string {
  const modelDisplay = [input.detail?.provider, input.detail?.model].filter(Boolean).join(' / ');
  const roundValue = input.detail?.originalRound ?? input.detail?.round;
  const finishReason = input.detail?.finishReason ?? input.detail?.evidence?.finishReason;
  const lines = [
    input.version ? t('Version: {version}', { version: input.version }) : null,
    t('Category: {category}', {
      category: input.detail ? categoryLabel(input.detail.kind) : t('Not classified'),
    }),
    t('Cause: {cause}', { cause: input.reason }),
    modelDisplay ? t('Model: {model}', { model: modelDisplay }) : null,
    roundValue !== undefined ? t('Round: {round}', { round: roundValue }) : null,
    input.detail?.retryCount !== undefined
      ? t('Auto retries: {count}', { count: input.detail.retryCount })
      : null,
    finishReason ? t('Finish reason: {reason}', { reason: finishReason }) : null,
    input.detail?.proxy
      ? t('Connection: through system proxy {proxy}', { proxy: input.detail.proxy })
      : t('Connection: direct'),
    input.detail?.attempts
      ? t('Retries: {count}', { count: input.detail.attempts })
      : null,
    t('Trace ID: {traceId}', { traceId: input.traceId }),
  ].filter((line): line is string => line !== null);
  return lines.join('\n');
}

function CopyDiagnostics({
  detail,
  reason,
  traceId,
}: {
  detail?: TurnFailureDetail;
  reason: string;
  traceId: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const text = buildDiagnostics({ detail, reason, traceId });
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="mt-2 flex items-center gap-2">
      <button
        type="button"
        onClick={() => void copy()}
        className="inline-flex items-center gap-1 rounded-agent-md border border-agent-border bg-agent-card px-2 py-0.5 text-[0.6875rem] hover:bg-agent-muted"
        data-action="copy-diagnostics"
      >
        <LuCopy className="h-3 w-3" />
        {copied ? t('Copied') : t('Copy diagnostic info')}
      </button>
      <span className="text-[0.6875rem] text-agent-muted-foreground">
        {t("Doesn't include your API key")}
      </span>
    </div>
  );
}

export default TurnFailureCard;

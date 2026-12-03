import { useState, type ReactNode } from 'react';
import {
  LuArrowRight,
  LuCheck,
  LuCircle,
  LuCircleCheck,
  LuCopy,
  LuListChecks,
  LuSquarePlus,
} from 'react-icons/lu';
import {
  parseProposedPlanBody,
  type ParsedProposedPlan,
} from '@steerable/agent-protocol';
import { t } from '@/i18n';
import {
  useCurrentMessageId,
  usePlanActionContext,
} from '@/lib/chat-mode-store';

/**
 * PlanTodoList — renders `<proposed_plan>` blocks and legacy ```` ```plan ````
 * fenced blocks as an actionable plan artifact card.
 *
 * Supports both simple checklist plans and rich Markdown specifications
 * (summaries, subheadings, nested code blocks, tables), plus an inline
 * Codex-style 3-way implementation footer on the latest actionable plan.
 */

export interface PlanItem {
  text: string;
  done: boolean;
}

export interface ParsedPlan {
  title: string | null;
  items: PlanItem[];
  notes: string[];
}

export function parsePlanContent(raw: string): ParsedPlan {
  const parsed = parseProposedPlanBody(raw);
  return {
    title: parsed.title,
    items: parsed.steps,
    notes: parsed.notes,
  };
}

export interface PlanTodoListProps {
  /** Raw inner text when rendered from a standalone ```` ```plan ```` code block. */
  content?: string;
  /** Pre-parsed plan model when split at the message level. */
  plan?: ParsedProposedPlan;
  /** Optional rich Markdown renderer injected by `Markdown.tsx` to avoid circular imports. */
  renderRichMarkdown?: (markdown: string) => ReactNode;
  /** True when this card is the last plan block in its parent message (default: true). */
  isLastPlanInMessage?: boolean;
}

export function PlanTodoList({
  content = '',
  plan: providedPlan,
  renderRichMarkdown,
  isLastPlanInMessage = true,
}: PlanTodoListProps) {
  const plan: ParsedProposedPlan = providedPlan ?? {
    syntax: 'fence',
    complete: true,
    ...parseProposedPlanBody(content),
  };
  const { title, steps: items, notes, hasRichMarkdown, bodyMarkdown, markdown } = plan;

  const [copied, setCopied] = useState(false);
  const currentMessageId = useCurrentMessageId();
  const planActionCtx = usePlanActionContext();

  const showActionFooter = Boolean(
    isLastPlanInMessage &&
      planActionCtx?.actionable &&
      currentMessageId &&
      planActionCtx.actionable.messageId === currentMessageId,
  );
  const contextUsedPercent = planActionCtx?.actionable?.contextUsedPercent ?? null;

  const handleCopy = () => {
    const copyText = markdown || content;
    if (!copyText || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      return;
    }
    void navigator.clipboard.writeText(copyText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <div
      className="my-2.5 overflow-hidden rounded-agent-lg border border-amber-400/50 bg-amber-400/5 not-italic dark:border-amber-500/30"
      data-testid="plan-todo-list"
    >
      <div className="flex items-center gap-2 border-b border-amber-400/30 bg-amber-400/10 px-3 py-2 dark:border-amber-500/20">
        <LuListChecks className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <span className="flex-1 truncate text-[0.8125rem] font-semibold text-amber-900 dark:text-amber-100">
          {title || t('Execution plan')}
        </span>
        {items.length > 0 && (
          <span className="shrink-0 rounded-full bg-amber-400/20 px-1.5 py-0.5 text-[0.625rem] font-medium text-amber-700 dark:text-amber-300">
            {items.filter((i) => i.done).length}/{items.length}
          </span>
        )}
        {markdown && (
          <button
            type="button"
            onClick={handleCopy}
            title={copied ? t('Copied') : t('Copy plan')}
            aria-label={copied ? t('Copied') : t('Copy plan')}
            data-testid="plan-copy"
            className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[0.6875rem] text-amber-800/80 transition-colors hover:bg-amber-400/20 hover:text-amber-900 dark:text-amber-200/80 dark:hover:text-amber-100"
          >
            {copied ? (
              <>
                <LuCheck className="h-3 w-3 shrink-0" />
                <span>{t('Copied')}</span>
              </>
            ) : (
              <>
                <LuCopy className="h-3 w-3 shrink-0" />
                <span className="hidden sm:inline">{t('Copy plan')}</span>
              </>
            )}
          </button>
        )}
      </div>

      {hasRichMarkdown && renderRichMarkdown && bodyMarkdown ? (
        <div className="px-3 py-2.5 text-[0.78125rem] leading-relaxed text-agent-foreground [&_pre]:bg-agent-canvas/90">
          {renderRichMarkdown(bodyMarkdown)}
        </div>
      ) : (
        <>
          {items.length > 0 && (
            <ol className="m-0 list-none space-y-1 px-3 py-2">
              {items.map((item, idx) => (
                <li key={idx} className="flex items-start gap-2 text-[0.8125rem] leading-relaxed">
                  {item.done ? (
                    <LuCircleCheck className="mt-[3px] h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                  ) : (
                    <LuCircle className="mt-[3px] h-3.5 w-3.5 shrink-0 text-amber-500/60" />
                  )}
                  <span
                    className={
                      item.done
                        ? 'text-agent-muted-foreground line-through'
                        : 'text-agent-foreground'
                    }
                  >
                    {item.text}
                  </span>
                </li>
              ))}
            </ol>
          )}
          {notes.length > 0 && (
            <div className="border-t border-amber-400/20 px-3 py-1.5 text-[0.75rem] text-agent-muted-foreground">
              {notes.map((note, idx) => (
                <p key={idx} className="my-0.5">
                  {note}
                </p>
              ))}
            </div>
          )}
        </>
      )}

      {showActionFooter && planActionCtx && currentMessageId && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs dark:border-amber-500/20"
          data-testid="plan-action-bar"
        >
          <div className="flex min-w-0 items-center gap-2 text-amber-800 dark:text-amber-200">
            <span className="font-medium">
              {t('Plan ready. How would you like to proceed?')}
            </span>
            {contextUsedPercent !== null && contextUsedPercent >= 25 && (
              <span className="rounded-full bg-amber-400/20 px-1.5 py-0.5 text-[0.625rem] text-amber-700 dark:text-amber-300">
                {t('{percent}% context used', { percent: contextUsedPercent })}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => planActionCtx.onDismiss(currentMessageId)}
              className="rounded-full px-2.5 py-1 text-agent-muted-foreground transition-colors hover:bg-agent-foreground/5 hover:text-agent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/50"
              data-testid="plan-dismiss"
            >
              {t('Keep refining')}
            </button>
            {planActionCtx.onExecuteInFreshChat && markdown && (
              <button
                type="button"
                onClick={() => planActionCtx.onExecuteInFreshChat?.(markdown)}
                title={t('Start a fresh chat in Agent mode with only this approved plan')}
                className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-agent-canvas/80 px-2.5 py-1 font-medium text-amber-800 transition-colors hover:bg-amber-400/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/50 dark:border-amber-400/35 dark:text-amber-200"
                data-testid="plan-execute-fresh"
              >
                <LuSquarePlus className="h-3.5 w-3.5 shrink-0" />
                <span>{t('Execute in new chat')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={planActionCtx.onExecuteInPlace}
              className="inline-flex items-center gap-1 rounded-full bg-agent-foreground px-3 py-1 font-medium text-agent-canvas transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/50"
              data-testid="plan-execute"
            >
              <span>{t('Execute plan')}</span>
              <LuArrowRight className="h-3.5 w-3.5 shrink-0" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default PlanTodoList;

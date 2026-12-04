import { useEffect, useRef, useState } from 'react';
import { LuChevronDown, LuShieldAlert, LuShieldCheck } from 'react-icons/lu';
import type { ExecPolicy } from '@/lib/exec-policy';
import { t } from '@/i18n';

/**
 * ExecPolicyPicker — WorkBuddy-style sandbox permission pill + Switch card.
 *
 * Default (`workspace`) runs files, commands, and snippets inside the workspace
 * without a prompt, and asks before leaving it. `Allow full access` (`full`)
 * runs local files, commands, and snippets without a prompt, rejects forced-delete
 * commands outside /tmp so the agent uses a safer approach, and still asks
 * for outward submissions.
 */

export function ExecPolicyPicker({
  policy,
  disabled,
  onChange,
  compactOnNarrow = false,
}: {
  policy: ExecPolicy;
  disabled: boolean;
  onChange: (policy: ExecPolicy) => void;
  compactOnNarrow?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const isFull = policy === 'full';

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent | MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const descriptionText = isFull
    ? t(
        'Full access is enabled. Local files, commands, and snippets run without a prompt. Forced-delete commands outside /tmp are rejected so the agent uses a safer approach; outward submissions still ask.',
      )
    : t(
        'Running with default permissions. Files, commands, and snippets inside the workspace run automatically. Access outside it, new packages, and destructive commands still ask.',
      );

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('Command sandbox')}
        data-testid="exec-policy-picker"
        title={descriptionText}
        onClick={() => setOpen((next) => !next)}
        className={[
          'inline-flex h-6 max-w-[150px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 text-[0.75rem] leading-[1.45] transition-colors disabled:cursor-not-allowed disabled:opacity-70',
          compactOnNarrow ? '@max-[420px]:w-6 @max-[420px]:justify-center @max-[420px]:px-0' : '',
          isFull
            ? 'border-amber-400/55 bg-amber-400/12 font-medium text-amber-700 dark:text-amber-300'
            : 'border-transparent bg-transparent text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
        ].filter(Boolean).join(' ')}
      >
        {isFull ? (
          <LuShieldAlert className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <LuShieldCheck className="h-3.5 w-3.5 shrink-0" />
        )}
        <span className={compactOnNarrow ? 'truncate @max-[420px]:sr-only' : 'truncate'}>
          {isFull ? t('Full access') : t('Default permissions')}
        </span>
        <LuChevronDown
          className={`h-3 w-3 shrink-0 text-current opacity-75 transition-transform ${
            open ? 'rotate-180' : ''
          } ${compactOnNarrow ? '@max-[420px]:hidden' : ''}`}
        />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={t('Command sandbox')}
          className="absolute bottom-full left-0 z-40 mb-1.5 w-64 max-w-[calc(100cqw-1rem)] rounded-agent-lg border border-agent-border bg-agent-canvas p-3 shadow-lg"
        >
          <p className="m-0 text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
            {descriptionText}
          </p>
          <div className="my-2.5 border-t border-agent-border/60" />
          <button
            type="button"
            role="switch"
            aria-checked={isFull}
            data-testid="exec-policy-full"
            onClick={() => {
              onChange(isFull ? 'workspace' : 'full');
              setOpen(false);
            }}
            className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-agent-sm py-0.5 text-left text-[0.75rem] font-medium text-agent-foreground transition-opacity hover:opacity-90"
          >
            <span>{t('Allow full access')}</span>
            <span
              aria-hidden="true"
              className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                isFull ? 'bg-amber-500' : 'bg-agent-muted-foreground/30'
              }`}
            >
              <span
                className={`h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                  isFull ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

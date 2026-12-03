import { useState, type ReactNode } from 'react';
import { LuChevronRight } from 'react-icons/lu';

/**
 * Codex × WorkBuddy 风格设置页基础排版原语：
 *   - SettingPageShell：右侧单页居中画布（单层标题 + 一句副标题 + 右上角就地动作）；
 *   - SettingSection + SettingRow：无厚重套盒，采用细分割线 divide-y 左文右控行；
 *   - SettingSwitch / SettingSegmented / SettingDisclosure：统一开关、紧凑分段与渐进披露。
 */

export function SettingPageShell({
  title,
  description,
  width = 'default',
  headerAction,
  banner,
  testId,
  children,
}: {
  title: string;
  description?: string;
  width?: 'default' | 'wide';
  headerAction?: ReactNode;
  banner?: ReactNode;
  testId?: string;
  children: ReactNode;
}) {
  const maxWidthClass = width === 'wide' ? 'max-w-3xl' : 'max-w-2xl';
  return (
    <div
      data-testid={testId}
      className="h-full w-full overflow-y-auto px-6 py-6"
    >
      <div className={`mx-auto w-full ${maxWidthClass} space-y-6 pb-8`}>
        {banner}
        <header className="flex items-start justify-between gap-4 border-b border-agent-border/60 pb-4">
          <div className="min-w-0">
            <h1 className="text-base font-semibold tracking-tight text-agent-foreground">
              {title}
            </h1>
            {description ? (
              <p className="mt-1 text-xs leading-relaxed text-agent-muted-foreground">
                {description}
              </p>
            ) : null}
          </div>
          {headerAction ? <div className="shrink-0">{headerAction}</div> : null}
        </header>
        <div className="space-y-6">{children}</div>
      </div>
    </div>
  );
}

export function SettingSection({
  title,
  description,
  action,
  id,
  testId,
  divided = true,
  children,
}: {
  title?: string;
  description?: string;
  action?: ReactNode;
  id?: string;
  testId?: string;
  divided?: boolean;
  children: ReactNode;
}) {
  return (
    <section id={id} data-testid={testId} className="space-y-2">
      {title || description || action ? (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            {title ? (
              <h2 className="text-xs font-semibold text-agent-foreground">{title}</h2>
            ) : null}
            {description ? (
              <p className="mt-0.5 text-xs leading-relaxed text-agent-muted-foreground">
                {description}
              </p>
            ) : null}
          </div>
          {action ? <div className="shrink-0">{action}</div> : null}
        </div>
      ) : null}
      <div
        className={
          divided
            ? 'divide-y divide-agent-border/60 border-t border-b border-agent-border/60'
            : 'space-y-3'
        }
      >
        {children}
      </div>
    </section>
  );
}

export function SettingRow({
  title,
  badge,
  description,
  control,
  align = 'center',
  testId,
  children,
}: {
  title: ReactNode;
  badge?: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  align?: 'center' | 'start';
  testId?: string;
  children?: ReactNode;
}) {
  return (
    <div data-testid={testId} className="py-3.5">
      <div
        className={`flex justify-between gap-6 ${
          align === 'start' ? 'items-start' : 'items-center'
        }`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-agent-foreground">{title}</span>
            {badge}
          </div>
          {description ? (
            <div className="mt-1 text-xs leading-relaxed text-agent-muted-foreground">
              {description}
            </div>
          ) : null}
        </div>
        {control ? <div className="shrink-0">{control}</div> : null}
      </div>
      {children ? <div className="mt-3">{children}</div> : null}
    </div>
  );
}

export function SettingSwitch({
  checked,
  onChange,
  disabled = false,
  label,
  testId,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
  testId?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      data-testid={testId}
      onClick={() => onChange(!checked)}
      className={[
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-transparent transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-agent-foreground/30 disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'bg-agent-foreground' : 'bg-agent-border',
      ].join(' ')}
    >
      <span
        aria-hidden="true"
        className={[
          'pointer-events-none inline-block h-4 w-4 rounded-full bg-agent-canvas shadow-2xs transition-transform',
          checked ? 'translate-x-4' : 'translate-x-0.5',
        ].join(' ')}
      />
    </button>
  );
}

export interface SegmentedOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly ariaLabel?: string;
  readonly testId?: string;
}

export function SettingSegmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  testId,
}: {
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange: (next: T) => void;
  ariaLabel: string;
  testId?: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      data-testid={testId}
      className="inline-flex items-center rounded-lg border border-agent-border/70 bg-agent-muted/50 p-0.5"
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={opt.ariaLabel ?? opt.label}
            data-testid={opt.testId}
            onClick={() => onChange(opt.value)}
            className={[
              'h-6 rounded-md px-2.5 text-xs transition-colors whitespace-nowrap',
              selected
                ? 'bg-agent-canvas font-medium text-agent-foreground shadow-2xs'
                : 'text-agent-muted-foreground hover:text-agent-foreground',
            ].join(' ')}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function SettingStatusBadge({
  tone,
  children,
  testId,
}: {
  tone: 'success' | 'warning' | 'danger' | 'neutral';
  children: ReactNode;
  testId?: string;
}) {
  const toneClass =
    tone === 'success'
      ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25'
      : tone === 'warning'
        ? 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25'
        : tone === 'danger'
          ? 'bg-agent-destructive/10 text-agent-destructive border-agent-destructive/25'
          : 'bg-agent-muted text-agent-muted-foreground border-agent-border';
  return (
    <span
      data-testid={testId}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[0.6875rem] font-medium ${toneClass}`}
    >
      {children}
    </span>
  );
}

export function SettingDisclosure({
  title,
  summary,
  defaultOpen = false,
  id,
  testId,
  children,
}: {
  title: string;
  summary?: string;
  defaultOpen?: boolean;
  id?: string;
  testId?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div id={id} data-testid={testId} className="border-t border-agent-border/60 pt-3">
      <button
        type="button"
        aria-expanded={open}
        data-testid={testId ? `${testId}-toggle` : undefined}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center justify-between gap-3 py-1 text-left transition-colors hover:text-agent-foreground"
      >
        <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-agent-foreground">
          <LuChevronRight
            className={`h-3.5 w-3.5 shrink-0 text-agent-muted-foreground transition-transform ${
              open ? 'rotate-90' : ''
            }`}
          />
          <span>{title}</span>
        </span>
        {!open && summary ? (
          <span className="truncate text-[0.6875rem] text-agent-muted-foreground">{summary}</span>
        ) : null}
      </button>
      {open ? <div className="mt-3 space-y-4 pl-5">{children}</div> : null}
    </div>
  );
}

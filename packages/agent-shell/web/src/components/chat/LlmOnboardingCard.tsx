import { LuKeyRound } from 'react-icons/lu';
import { t } from '@/i18n';

export interface LlmOnboardingCardProps {
  /** `hero` for the empty-chat home screen; `inline` for active chat banners. */
  variant?: 'hero' | 'inline';
  onOpenSetup: () => void;
}

/**
 * Non-blocking onboarding prompt shown when no model API key is configured.
 *
 * Keeps the workspace and composer accessible while giving first-time users a
 * clear, single-click path to configure a provider key or local Ollama.
 */
export function LlmOnboardingCard({
  variant = 'hero',
  onOpenSetup,
}: LlmOnboardingCardProps) {
  if (variant === 'inline') {
    return (
      <div
        data-testid="llm-onboarding-banner"
        className="mx-2.5 mb-1.5 flex select-none items-center justify-between gap-2 rounded-agent-md border border-amber-500/30 bg-amber-500/[0.06] px-2.5 py-1.5 text-xs"
      >
        <span className="flex min-w-0 items-center gap-1.5 text-agent-foreground">
          <LuKeyRound className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="min-w-0 truncate">
            {t('No model API key configured. Set up a key or switch to local Ollama before sending.')}
          </span>
        </span>
        <button
          type="button"
          data-testid="llm-onboarding-setup"
          onClick={onOpenSetup}
          className="shrink-0 rounded-agent-sm bg-agent-foreground px-2.5 py-1 text-[0.6875rem] font-medium text-agent-canvas transition-opacity hover:opacity-90"
        >
          {t('Set up API key')}
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="llm-onboarding-card"
      className="mx-2.5 mb-2.5 flex select-none items-center justify-between gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/[0.06] px-3.5 py-2.5"
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <span
          className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-agent-md bg-amber-500/15 text-amber-600 dark:text-amber-400"
          aria-hidden="true"
        >
          <LuKeyRound className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0">
          <p className="text-xs font-medium text-agent-foreground">
            {t('Connect a model API key to get started')}
          </p>
          <p className="mt-0.5 text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
            {t('Paste a DeepSeek, OpenAI, or Claude key, or switch to local Ollama. Stored on this device only.')}
          </p>
        </div>
      </div>
      <button
        type="button"
        data-testid="llm-onboarding-setup"
        onClick={onOpenSetup}
        className="shrink-0 rounded-agent-md bg-agent-foreground px-3 py-1.5 text-xs font-medium text-agent-canvas transition-opacity hover:opacity-90"
      >
        {t('Set up API key')}
      </button>
    </div>
  );
}

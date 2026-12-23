import { useEffect, useState } from 'react';
import { t } from '@/i18n';
import type { LlmCredentialStatus } from '@/lib/local-api';
import {
  readHomeOnboarding,
  resolveMissingKeyView,
  saveHomeOnboarding,
  subscribeHomeOnboarding,
  type HomeOnboardingState,
} from '@/lib/onboarding-state';

interface Props {
  status?: LlmCredentialStatus | null;
  modelOverride?: string | null;
  missing: boolean;
  loading: boolean;
  onOpenSetup?: () => void;
  onNavigate?: (to: string) => void;
  refreshAgents?: (options: { throwOnError: true }) => Promise<void>;
}

export function HomeOnboardingCard({ missing, loading, onOpenSetup }: Props) {
  const [state, setState] = useState<HomeOnboardingState>(readHomeOnboarding);

  useEffect(() => subscribeHomeOnboarding(setState), []);

  if (loading) return <div aria-busy="true" className={`mx-2.5 ${state.dismissed ? 'min-h-10' : 'min-h-28'}`} />;
  const view = resolveMissingKeyView(missing, state);
  if (!view || !onOpenSetup) return null;

  if (view === 'compact') {
    return (
      <section data-testid="llm-onboarding-card" aria-label={t('Quick start')} className="mx-2.5 mb-3 flex items-center justify-between gap-3 rounded-2xl border border-agent-border/90 bg-agent-canvas px-4 py-2.5 text-xs text-agent-foreground">
        <span className="font-medium">{t('Connect a model API key to get started')}</span>
        <button type="button" data-testid="llm-onboarding-setup" onClick={onOpenSetup} className="shrink-0 text-[0.6875rem] underline underline-offset-2 hover:text-agent-muted-foreground">{t('Set up API key')}</button>
      </section>
    );
  }

  const update = (next: HomeOnboardingState) => {
    saveHomeOnboarding(next);
    setState(next);
  };

  return (
    <section
      data-testid="llm-onboarding-card"
      aria-label={t('Quick start')}
      className="mx-2.5 mb-3 rounded-2xl border border-agent-border/90 bg-agent-canvas px-4 py-3 text-xs text-agent-foreground"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium">{t('Connect a model API key to get started')}</p>
          <p className="mt-1 leading-relaxed text-agent-muted-foreground">
            {t('Connect DeepSeek, OpenAI, Anthropic, or Alibaba Cloud, or use local Ollama without a key. Keys stay on this device.')}
          </p>
        </div>
        <button
          type="button"
          data-testid="llm-onboarding-setup"
          onClick={onOpenSetup}
          className="shrink-0 rounded-full bg-agent-foreground px-3.5 py-2 font-medium text-agent-canvas transition-opacity hover:opacity-90"
        >
          {t('Set up API key')}
        </button>
        <button
          type="button"
          aria-label={t('Dismiss')}
          onClick={() => update({ ...state, dismissed: true })}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-agent-muted-foreground transition-colors hover:bg-agent-muted hover:text-agent-foreground"
        >
          ×
        </button>
      </div>
    </section>
  );
}

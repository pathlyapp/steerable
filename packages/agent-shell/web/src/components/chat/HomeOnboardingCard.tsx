import { useState } from 'react';
import { LuCheck, LuX } from 'react-icons/lu';
import { t } from '@/i18n';
import { getPackHomeOnboardingSteps, type PackHomeOnboardingStepProps } from '@/packs/registry';
import type { LlmCredentialStatus } from '@/lib/local-api';
import { readHomeOnboarding, resolveHomeOnboardingView, saveHomeOnboarding, type HomeOnboardingState } from '@/lib/onboarding-state';
import { refreshSlashSources } from '@/lib/slash-sources';
import { vendorLabel } from '@/components/settings/llm-vendors';

interface Props {
  status: LlmCredentialStatus | null;
  modelOverride?: string | null;
  missing: boolean;
  loading: boolean;
  onOpenSetup?: () => void;
  onNavigate: PackHomeOnboardingStepProps['onNavigate'];
  refreshAgents: (options: { throwOnError: true }) => Promise<void>;
}

export function HomeOnboardingCard({ status, modelOverride, missing, loading, onOpenSetup, onNavigate, refreshAgents }: Props) {
  const [state, setState] = useState(readHomeOnboarding);
  const steps = getPackHomeOnboardingSteps();
  const view = resolveHomeOnboardingView(missing, state, steps);
  if (loading) return <div aria-busy="true" className={state.dismissed ? 'min-h-10' : 'min-h-28'} />;
  if (!view || (onOpenSetup && !status)) return null;

  const update = (next: HomeOnboardingState) => {
    saveHomeOnboarding(next);
    setState(next);
  };
  const compact = view.kind === 'compact';
  const currentIndex = view.kind === 'step' ? steps.indexOf(view.step) + 2 : 1;
  const model = modelOverride || status?.model;
  return (
    <section data-testid="llm-onboarding-card" aria-label={t('Quick start')} className="mb-3 rounded-agent-lg border border-agent-border bg-agent-canvas px-3.5 py-2.5 text-xs text-agent-foreground">
      {!compact && (
        <div className="mb-2 flex items-center justify-between text-agent-muted-foreground">
          <span>{t('Quick start')} · {currentIndex} / {steps.length + 1}</span>
          <button type="button" aria-label={t('Dismiss')} onClick={() => update({ ...state, dismissed: true })} className="rounded p-1 hover:bg-agent-muted"><LuX /></button>
        </div>
      )}
      {missing ? (
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="font-medium">{t('Connect a model API key to get started')}</p>
            {!compact && <p className="mt-1 text-agent-muted-foreground">{t('Connect DeepSeek, OpenAI, Anthropic, or Alibaba Cloud, or use local Ollama without a key. Keys stay on this device.')}</p>}
          </div>
          <button type="button" data-testid="llm-onboarding-setup" onClick={onOpenSetup} className="shrink-0 rounded-agent-md bg-agent-foreground px-3 py-1.5 font-medium text-agent-canvas">{t('Set up API key')}</button>
        </div>
      ) : status && (
        <div className="flex items-center gap-2">
          <LuCheck aria-hidden="true" className="shrink-0 text-emerald-600" />
          <span className="min-w-0 flex-1 truncate">{t('Model ready')} · {vendorLabel(status.vendorId ?? status.provider)}{model && ` / ${model}`}</span>
          {onOpenSetup && <button type="button" onClick={onOpenSetup} className="underline">{t('Change')}</button>}
        </div>
      )}
      {!compact && steps.map((step, index) => {
        if (state.completedStepIds.includes(step.stepId)) return null;
        const active = view.kind === 'step' && view.step === step;
        return <div key={step.stepId} className="mt-2 border-t border-agent-border pt-2">
          <p className={active ? 'mb-1 font-medium' : 'text-agent-muted-foreground'}>{index + 2}. {typeof step.title === 'function' ? step.title() : step.title}</p>
          {active && <step.Component
            onComplete={() => update({ ...state, completedStepIds: [...state.completedStepIds, step.stepId] })}
            onNavigate={onNavigate}
            onCapabilitiesChanged={async () => { await Promise.all([refreshAgents({ throwOnError: true }), refreshSlashSources({ afterImport: true })]); }}
          />}
        </div>;
      })}
    </section>
  );
}

import { useEffect, useState, type ReactNode } from 'react';
import { getPackHomeFooterPrompts } from '@/packs/registry';
import {
  completeHomeFooterPrompt,
  readHomeOnboarding,
  resolveActiveFooterPrompt,
  subscribeHomeOnboarding,
  type HomeOnboardingState,
} from '@/lib/onboarding-state';

interface Props {
  missing: boolean;
  loading?: boolean;
  onCapabilitiesChanged: () => void | Promise<void>;
  onChatsChanged: () => void | Promise<void>;
  onNavigate: (to: string) => void;
}

export function HomeFooterSlot({
  missing,
  loading = false,
  onCapabilitiesChanged,
  onChatsChanged,
  onNavigate,
}: Props): ReactNode {
  const [state, setState] = useState<HomeOnboardingState>(readHomeOnboarding);

  useEffect(() => subscribeHomeOnboarding(setState), []);

  if (loading) return null;
  const active = resolveActiveFooterPrompt(missing, state, getPackHomeFooterPrompts());
  if (!active) return null;

  const { promptId, Component } = active;
  return (
    <Component
      key={promptId}
      onDismissOrComplete={() => {
        setState(completeHomeFooterPrompt(promptId));
      }}
      onCapabilitiesChanged={onCapabilitiesChanged}
      onChatsChanged={onChatsChanged}
      onNavigate={onNavigate}
    />
  );
}

import { useState, type ReactNode } from 'react';
import { getPackHomeFooterPrompts } from '@/packs/registry';
import { completeHomeFooterPrompt, readHomeOnboarding } from '@/lib/onboarding-state';

interface Props {
  missing: boolean;
  onCapabilitiesChanged: () => void | Promise<void>;
  onChatsChanged: () => void | Promise<void>;
  onNavigate: (to: string) => void;
}

export function HomeFooterSlot({ missing, onCapabilitiesChanged, onChatsChanged, onNavigate }: Props): ReactNode {
  const [completedPromptIds, setCompletedPromptIds] = useState(
    () => new Set(readHomeOnboarding().completedStepIds),
  );
  if (missing) return null;

  return getPackHomeFooterPrompts()
    .filter(({ promptId }) => !completedPromptIds.has(promptId))
    .map(({ promptId, Component }) => (
      <Component
        key={promptId}
        onDismissOrComplete={() => {
          const next = completeHomeFooterPrompt(promptId);
          setCompletedPromptIds(new Set(next.completedStepIds));
        }}
        onCapabilitiesChanged={onCapabilitiesChanged}
        onChatsChanged={onChatsChanged}
        onNavigate={onNavigate}
      />
    ));
}

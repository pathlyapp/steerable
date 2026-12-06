const storageKey = 'steerable.homeOnboarding.v1';

export interface HomeOnboardingState {
  dismissed: boolean;
  completedStepIds: string[];
}

export function readHomeOnboarding(): HomeOnboardingState {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (value && Array.isArray(value.completedStepIds)) {
      return {
        dismissed: value.dismissed === true,
        completedStepIds: value.completedStepIds.filter((id: unknown) => typeof id === 'string'),
      };
    }
  } catch { /* Storage can be disabled in embedded browsers. */ }
  return { dismissed: false, completedStepIds: [] };
}

export function saveHomeOnboarding(state: HomeOnboardingState): void {
  try { localStorage.setItem(storageKey, JSON.stringify(state)); } catch { /* Keep the in-memory choice. */ }
}

/** Records a footer prompt as completed or dismissed in the shared v1 state. */
export function completeHomeFooterPrompt(promptId: string, state = readHomeOnboarding()): HomeOnboardingState {
  const next = state.completedStepIds.includes(promptId)
    ? state
    : { ...state, completedStepIds: [...state.completedStepIds, promptId] };
  saveHomeOnboarding(next);
  return next;
}

export function resolveHomeOnboardingView<T extends { stepId: string }>(
  missing: boolean, state: HomeOnboardingState, steps: readonly T[],
) {
  const pending = steps.find((step) => !state.completedStepIds.includes(step.stepId));
  if (missing) return { kind: state.dismissed || !pending ? 'compact' : 'setup' } as const;
  if (state.dismissed || !pending) return null;
  return { kind: 'step', step: pending } as const;
}

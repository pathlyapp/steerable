const storageKey = 'steerable.homeOnboarding.v1';
export const HOME_ONBOARDING_CHANGED_EVENT = 'steerable:home-onboarding-changed';

export interface HomeOnboardingState {
  /** Controls only whether the missing-key card (`missing === true`) collapses to a compact bar. */
  dismissed: boolean;
  /** Completed or explicitly dismissed pack footer `promptId` entries. */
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
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent<HomeOnboardingState>(HOME_ONBOARDING_CHANGED_EVENT, { detail: state }));
  }
}

export function subscribeHomeOnboarding(listener: (state: HomeOnboardingState) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const onChange = (event: Event) => {
    const detail = (event as CustomEvent<HomeOnboardingState>).detail;
    listener(detail ?? readHomeOnboarding());
  };
  window.addEventListener(HOME_ONBOARDING_CHANGED_EVENT, onChange);
  return () => window.removeEventListener(HOME_ONBOARDING_CHANGED_EVENT, onChange);
}

/** Records a footer prompt as completed or dismissed in the shared v1 state. */
export function completeHomeFooterPrompt(promptId: string, state = readHomeOnboarding()): HomeOnboardingState {
  const next = state.completedStepIds.includes(promptId)
    ? state
    : { ...state, completedStepIds: [...state.completedStepIds, promptId] };
  saveHomeOnboarding(next);
  return next;
}

export function resolveMissingKeyView(
  missing: boolean,
  state: HomeOnboardingState,
): 'setup' | 'compact' | null {
  if (!missing) return null;
  return state.dismissed ? 'compact' : 'setup';
}

export function resolveActiveFooterPrompt<T extends { promptId: string }>(
  missing: boolean,
  state: HomeOnboardingState,
  prompts: readonly T[],
): T | null {
  if (missing) return null;
  return prompts.find((item) => !state.completedStepIds.includes(item.promptId)) ?? null;
}

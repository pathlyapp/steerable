import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  completeHomeFooterPrompt,
  readHomeOnboarding,
  resolveActiveFooterPrompt,
  resolveMissingKeyView,
  saveHomeOnboarding,
} from '@/lib/onboarding-state';
import {
  getPackHomeFooterPrompts,
  getPackHomeStarters,
  registerPackRenderer,
  type PackHomeFooterPromptProps,
} from '@/packs/registry';
import { HomeFooterSlot } from './HomeFooterSlot';
import { HomeOnboardingCard } from './HomeOnboardingCard';

const props = {
  status: {
    ok: true,
    source: 'env' as const,
    envNames: [],
    provider: 'openai-compat',
    vendorId: 'deepseek',
    model: 'test-model',
  },
  loading: false,
  missing: false,
  onOpenSetup: vi.fn(),
  refreshAgents: vi.fn(),
  onNavigate: vi.fn(),
};

let language = 'en';
const footerPrompts = [
  {
    promptId: 'example-footer-import',
    Component: ({
      onDismissOrComplete,
      onCapabilitiesChanged,
      onChatsChanged,
      onNavigate,
    }: PackHomeFooterPromptProps) => (
      <div data-testid="example-footer-prompt">
        <button type="button" onClick={onDismissOrComplete}>
          Complete footer prompt
        </button>
        <button
          type="button"
          onClick={() => {
            void onCapabilitiesChanged();
            void onChatsChanged();
            onNavigate('/settings');
          }}
        >
          Trigger host callbacks
        </button>
      </div>
    ),
  },
];

registerPackRenderer('example', {
  homeFooterPrompts: footerPrompts,
  homeStarters: () => [{ id: 'starter', title: language, prompt: 'example', summary: '', tag: '' }],
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('home onboarding and footer prompt contract', () => {
  it('T-UNIT-R1-01 keeps pack footer prompt order, evaluates starters lazily, and rejects duplicate packId', () => {
    expect(getPackHomeFooterPrompts()).toEqual(footerPrompts);
    expect(getPackHomeStarters()[0].title).toBe('en');
    language = 'zh';
    expect(getPackHomeStarters()[0].title).toBe('zh');
    expect(() => registerPackRenderer('example', {})).toThrow('duplicate');
  });

  it('T-UNIT-R1-02 decouples missing-key dismissal from footer prompt completion and preserves v1 storage', () => {
    const prompts = [{ promptId: 'pack-import' }];

    // Scenario A: missing key default -> setup card on top, no footer prompt at bottom
    const fresh = readHomeOnboarding();
    expect(resolveMissingKeyView(true, fresh)).toBe('setup');
    expect(resolveActiveFooterPrompt(true, fresh, prompts)).toBeNull();

    // Scenario B: dismissing the missing-key card does NOT suppress the footer prompt once a key is configured
    saveHomeOnboarding({ dismissed: true, completedStepIds: [] });
    const afterDismiss = readHomeOnboarding();
    expect(resolveMissingKeyView(false, afterDismiss)).toBeNull();
    expect(resolveActiveFooterPrompt(false, afterDismiss, prompts)).toEqual(prompts[0]);

    // Scenario C: v1 storage with completedStepIds suppresses the footer prompt after upgrade
    completeHomeFooterPrompt('pack-import');
    const upgraded = readHomeOnboarding();
    expect(resolveMissingKeyView(false, upgraded)).toBeNull();
    expect(resolveActiveFooterPrompt(false, upgraded, prompts)).toBeNull();

    // Scenario D: deleting all valid keys later still falls back to compact missing-key reminder
    saveHomeOnboarding({ dismissed: true, completedStepIds: ['pack-import'] });
    expect(resolveMissingKeyView(true, readHomeOnboarding())).toBe('compact');
  });

  it('T-UI-R1-03 renders a single-step missing-key card without step counters and returns null when ready', () => {
    const view = render(<HomeOnboardingCard {...props} missing loading />);
    expect(screen.queryByTestId('llm-onboarding-card')).toBeNull();

    view.rerender(<HomeOnboardingCard {...props} missing />);
    const card = screen.getByTestId('llm-onboarding-card');
    expect(screen.getByTestId('llm-onboarding-setup')).toBeTruthy();
    expect(card.textContent).not.toMatch(/\b[12]\s*\/\s*2\b/);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.getByTestId('llm-onboarding-card')).toBeTruthy();

    view.rerender(<HomeOnboardingCard {...props} />);
    expect(screen.queryByTestId('llm-onboarding-card')).toBeNull();
  });

  it('T-UI-R1-04 mounts HomeFooterSlot only when credentials are loaded and ready, and persists completion', () => {
    const onCapabilitiesChanged = vi.fn();
    const onChatsChanged = vi.fn();
    const onNavigate = vi.fn();

    const view = render(
      <HomeFooterSlot
        missing={false}
        loading
        onCapabilitiesChanged={onCapabilitiesChanged}
        onChatsChanged={onChatsChanged}
        onNavigate={onNavigate}
      />,
    );
    expect(screen.queryByTestId('example-footer-prompt')).toBeNull();

    view.rerender(
      <HomeFooterSlot
        missing
        loading={false}
        onCapabilitiesChanged={onCapabilitiesChanged}
        onChatsChanged={onChatsChanged}
        onNavigate={onNavigate}
      />,
    );
    expect(screen.queryByTestId('example-footer-prompt')).toBeNull();

    view.rerender(
      <HomeFooterSlot
        missing={false}
        loading={false}
        onCapabilitiesChanged={onCapabilitiesChanged}
        onChatsChanged={onChatsChanged}
        onNavigate={onNavigate}
      />,
    );
    expect(screen.getByTestId('example-footer-prompt')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Trigger host callbacks' }));
    expect(onCapabilitiesChanged).toHaveBeenCalledOnce();
    expect(onChatsChanged).toHaveBeenCalledOnce();
    expect(onNavigate).toHaveBeenCalledWith('/settings');

    fireEvent.click(screen.getByRole('button', { name: 'Complete footer prompt' }));
    expect(screen.queryByTestId('example-footer-prompt')).toBeNull();
    expect(readHomeOnboarding().completedStepIds).toContain('example-footer-import');
  });
});

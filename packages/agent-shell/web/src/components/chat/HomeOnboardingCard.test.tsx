import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { registerPackRenderer, getPackHomeStarters, getPackHomeOnboardingSteps, type PackHomeOnboardingStepProps } from '@/packs/registry';
import { HomeOnboardingCard } from './HomeOnboardingCard';

const props = {
  status: { ok: true, source: 'env' as const, envNames: [], provider: 'openai-compat', vendorId: 'deepseek', model: 'test-model' },
  loading: false, missing: false, onOpenSetup: vi.fn(), refreshAgents: vi.fn(), onNavigate: vi.fn(),
};
let language = 'en';
const steps = [{ stepId: 'skills', title: 'Skills', Component: ({ onComplete, onCapabilitiesChanged }: PackHomeOnboardingStepProps) => <>
  <button onClick={onComplete}>Finish import</button>
  <button onClick={() => { void Promise.resolve(onCapabilitiesChanged()).catch(reportRefreshFailure); }}>Refresh imported lists</button>
</> }];
const reportRefreshFailure = vi.fn();
registerPackRenderer('example', {
  homeOnboardingSteps: steps,
  homeStarters: () => [{ id: 'starter', title: language, prompt: 'example', summary: '', tag: '' }],
});

afterEach(() => { cleanup(); localStorage.clear(); });

it('keeps pack step order and evaluates starter text in the current language', () => {
  expect(getPackHomeOnboardingSteps()).toEqual(steps);
  expect(getPackHomeStarters()[0].title).toBe('en');
  language = 'zh';
  expect(getPackHomeStarters()[0].title).toBe('zh');
  expect(() => registerPackRenderer('example', {})).toThrow('duplicate');
});

it('renders only the compact credential setup when a model is missing', () => {
  const view = render(<HomeOnboardingCard {...props} missing loading />);
  expect(screen.queryByTestId('llm-onboarding-card')).toBeNull();
  view.rerender(<HomeOnboardingCard {...props} missing />);
  expect(screen.getByTestId('llm-onboarding-setup')).toBeTruthy();
  expect(screen.queryByText('Finish import')).toBeNull();
  view.rerender(<HomeOnboardingCard {...props} />);
  expect(screen.queryByTestId('llm-onboarding-card')).toBeNull();
});

it('keeps credential setup accessible after dismissal', () => {
  const view = render(<HomeOnboardingCard {...props} missing />);
  screen.getByRole('button', { name: 'Dismiss' }).click();
  expect(screen.getByTestId('llm-onboarding-card')).toBeTruthy();
  view.rerender(<HomeOnboardingCard {...props} />);
  expect(screen.queryByTestId('llm-onboarding-card')).toBeNull();
});

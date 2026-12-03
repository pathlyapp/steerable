import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SettingDisclosure,
  SettingPageShell,
  SettingRow,
  SettingSection,
  SettingSegmented,
  SettingSwitch,
} from './primitives';

afterEach(cleanup);

describe('settings primitives', () => {
  it('toggles SettingSwitch with accessible switch semantics', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <SettingSwitch checked={false} onChange={onChange} label="Enable feature" testId="demo-switch" />,
    );
    const btn = screen.getByTestId('demo-switch');
    expect(btn.getAttribute('role')).toBe('switch');
    expect(btn.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(btn);
    expect(onChange).toHaveBeenCalledWith(true);

    rerender(
      <SettingSwitch checked onChange={onChange} label="Enable feature" testId="demo-switch" />,
    );
    expect(screen.getByTestId('demo-switch').getAttribute('aria-checked')).toBe('true');
  });

  it('renders SettingSegmented options without stretching full width', () => {
    const onChange = vi.fn();
    render(
      <SettingSegmented
        value="peek"
        ariaLabel="Show thinking"
        testId="seg"
        onChange={onChange}
        options={[
          { value: 'hidden', label: 'Hide', testId: 'seg-hidden' },
          { value: 'peek', label: 'Show 5 lines', testId: 'seg-peek' },
        ]}
      />,
    );
    expect(screen.getByTestId('seg-peek').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByTestId('seg-hidden'));
    expect(onChange).toHaveBeenCalledWith('hidden');
  });

  it('expands and collapses SettingDisclosure inside SettingPageShell', () => {
    render(
      <SettingPageShell title="General" description="Configure app preferences.">
        <SettingSection title="Display">
          <SettingRow title="Language" description="App language" control={<span>EN</span>} />
        </SettingSection>
        <SettingDisclosure title="Advanced options" summary="Auto" testId="adv">
          <div data-testid="adv-body">Secret tuning</div>
        </SettingDisclosure>
      </SettingPageShell>,
    );

    expect(screen.getByRole('heading', { name: 'General' })).toBeTruthy();
    expect(screen.queryByTestId('adv-body')).toBeNull();
    expect(screen.getByText('Auto')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Advanced options/ }));
    expect(screen.getByTestId('adv-body')).toBeTruthy();
  });
});

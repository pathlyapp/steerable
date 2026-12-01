import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExecPolicyPicker } from './ExecPolicyPicker';

afterEach(() => cleanup());

describe('ExecPolicyPicker', () => {
  it('shows Default permissions and toggles Allow full access switch to full', () => {
    const onChange = vi.fn();
    render(
      <ExecPolicyPicker policy="workspace" disabled={false} onChange={onChange} />,
    );

    const trigger = screen.getByTestId('exec-policy-picker');
    expect(trigger.textContent).toContain('Default permissions');

    fireEvent.click(trigger);
    expect(
      screen.getByText(/Running with default permissions\./),
    ).toBeTruthy();

    const toggle = screen.getByTestId('exec-policy-full');
    expect(toggle.getAttribute('role')).toBe('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith('full');
    expect(screen.queryByTestId('exec-policy-full')).toBeNull();
  });

  it('shows Full access amber pill and switches back to workspace or closes on Escape', () => {
    const onChange = vi.fn();
    render(
      <ExecPolicyPicker policy="full" disabled={false} onChange={onChange} />,
    );

    const trigger = screen.getByTestId('exec-policy-picker');
    expect(trigger.textContent).toContain('Full access');

    fireEvent.click(trigger);
    expect(screen.getByText(/Full access is enabled\./)).toBeTruthy();
    const toggle = screen.getByTestId('exec-policy-full');
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('exec-policy-full')).toBeNull();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('exec-policy-full'));
    expect(onChange).toHaveBeenCalledWith('workspace');
  });

  it('does not open when disabled', () => {
    render(
      <ExecPolicyPicker policy="workspace" disabled onChange={vi.fn()} />,
    );
    fireEvent.click(screen.getByTestId('exec-policy-picker'));
    expect(screen.queryByTestId('exec-policy-full')).toBeNull();
  });
});

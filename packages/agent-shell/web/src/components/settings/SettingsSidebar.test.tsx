import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsSidebar } from './SettingsSidebar';
import { buildSettingsNavEntries } from './settings-registry';

afterEach(cleanup);

describe('SettingsSidebar', () => {
  it('renders three semantic groups, active page state, and triggers back navigation', () => {
    const onSelectTab = vi.fn();
    const onBack = vi.fn();
    const entries = buildSettingsNavEntries({ releaseVersion: '0.2.2' });

    render(
      <SettingsSidebar
        entries={entries}
        activeTabId="llm"
        onSelectTab={onSelectTab}
        onBack={onBack}
      />,
    );

    expect(screen.getByText('App')).toBeTruthy();
    expect(screen.getByText('Capabilities')).toBeTruthy();
    expect(screen.getByText('Data & privacy')).toBeTruthy();
    expect(screen.getByTestId('settings-nav-item-llm').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('settings-nav-item-about').textContent).toContain('v0.2.2');

    expect(screen.getByTestId('settings-nav-item-plugins')).toBeTruthy();
    expect(screen.queryByTestId('settings-nav-item-mcp')).toBeNull();

    fireEvent.click(screen.getByTestId('settings-nav-item-plugins'));
    expect(onSelectTab).toHaveBeenCalledWith('plugins');

    fireEvent.click(screen.getByTestId('settings-back'));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('filters items by keyword, selects via Enter, and exits on Escape when query is empty', () => {
    const onSelectTab = vi.fn();
    const onBack = vi.fn();
    const entries = buildSettingsNavEntries();

    render(
      <SettingsSidebar
        entries={entries}
        activeTabId="general"
        onSelectTab={onSelectTab}
        onBack={onBack}
      />,
    );

    const search = screen.getByTestId('settings-search-input');
    fireEvent.change(search, { target: { value: 'tavily' } });
    expect(screen.getByTestId('settings-nav-item-plugins')).toBeTruthy();
    expect(screen.queryByTestId('settings-nav-item-web-search')).toBeNull();
    expect(screen.queryByTestId('settings-nav-item-general')).toBeNull();

    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onSelectTab).toHaveBeenCalledWith('plugins');

    // First Escape clears the search query without leaving settings
    fireEvent.keyDown(search, { key: 'Escape' });
    expect((search as HTMLInputElement).value).toBe('');
    expect(onBack).not.toHaveBeenCalled();

    // Second Escape on empty search exits back to chat
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('shows an empty message when no setting matches the query', () => {
    render(
      <SettingsSidebar
        entries={buildSettingsNavEntries()}
        activeTabId="general"
        onSelectTab={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByTestId('settings-search-input'), {
      target: { value: 'nonexistent-xyz' },
    });
    expect(screen.getByTestId('settings-search-empty')).toBeTruthy();
  });
});

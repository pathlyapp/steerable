/**
 * 产品关掉设置项时设置页与左侧导航均不渲染对应能力。
 */
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSettingsNavEntries } from '@/components/settings/settings-registry';

const hidden = new Set<string>();

vi.mock('@/lib/host-tools', () => ({
  settingsChrome: (id: string) => !hidden.has(id),
}));

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: () => true,
  getHostBridge: () => null,
}));

vi.mock('@/components/settings/LlmSettingsPanel', () => ({
  LlmSettingsPanel: () => <div data-testid="llm-panel" />,
}));
vi.mock('@/components/settings/InsightsSettingsPanel', () => ({
  InsightsSettingsPanel: () => <div data-testid="insights-panel" />,
}));
vi.mock('@/components/settings/TelemetrySettingsPanel', () => ({
  TelemetrySettingsPanel: () => <div data-testid="telemetry-panel" />,
}));
vi.mock('@/components/settings/UsagePanel', () => ({
  UsagePanel: () => <div data-testid="usage-panel" />,
}));
vi.mock('@/components/settings/WebSearchSettingsPanel', () => ({
  WebSearchSettingsPanel: () => null,
}));
vi.mock('@/components/settings/SecuritySettingsPanel', () => ({
  SecuritySettingsPanel: () => null,
}));
vi.mock('@/components/settings/DiagnoseSettingsPanel', () => ({
  DiagnoseSettingsPanel: () => null,
}));
vi.mock('@/components/settings/AppearanceSettingsPanel', () => ({
  AppearanceSettingsPanel: () => <div data-testid="appearance-panel" />,
}));

const { SettingsPage } = await import('./SettingsPage');

afterEach(() => {
  cleanup();
  hidden.clear();
});

describe('SettingsPage 设置项 chrome', () => {
  it('关掉 diagnose / security / telemetry 时不渲染对应分段，界面、用量、洞察和模型仍在', () => {
    hidden.add('diagnose');
    hidden.add('security');
    hidden.add('telemetry');

    const navIds = buildSettingsNavEntries().map((item) => item.id);
    expect(navIds).toContain('general');
    expect(navIds).toContain('llm');
    expect(navIds).toContain('usage');
    expect(navIds).toContain('security'); // insights 仍开启，故安全与隐私子页保留但隐藏沙箱与遥测

    const generalView = render(
      <MemoryRouter initialEntries={['/settings']}>
        <SettingsPage />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('settings-section-appearance')).toBeTruthy();
    generalView.unmount();

    const usageView = render(
      <MemoryRouter initialEntries={['/settings?tab=usage']}>
        <SettingsPage />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('settings-section-usage')).toBeTruthy();
    expect(screen.queryByTestId('settings-section-diagnose')).toBeNull();
    usageView.unmount();

    const secView = render(
      <MemoryRouter initialEntries={['/settings?tab=security']}>
        <SettingsPage />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('settings-section-insights')).toBeTruthy();
    expect(screen.queryByTestId('settings-section-security')).toBeNull();
    expect(screen.queryByTestId('settings-section-telemetry')).toBeNull();
    secView.unmount();
  });
});

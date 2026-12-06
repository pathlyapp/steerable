import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureI18n, registerLocale, resetI18nForTests } from '@/i18n/runtime';
import { registerPackRenderer } from '@/packs/registry';

const { save, llmMounted } = vi.hoisted(() => ({
  save: vi.fn(async () => {}),
  llmMounted: vi.fn(),
}));

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: () => true,
  getHostBridge: () => null,
}));

vi.mock('@/components/settings/LlmSettingsPanel', async () => {
  const react = await import('react');
  return {
    LlmSettingsPanel: react.forwardRef(function MockLlm(
      props: { onSaveUiChange?: (ui: { saving: boolean; savedOk: boolean; loading: boolean; detail?: boolean }) => void },
      ref,
    ) {
      react.useImperativeHandle(ref, () => ({ save }));
      react.useEffect(() => {
        llmMounted();
        props.onSaveUiChange?.({ saving: false, savedOk: false, loading: false, detail: true });
      }, [props.onSaveUiChange]);
      return <div data-testid="llm-panel" />;
    }),
  };
});

vi.mock('@/components/settings/InsightsSettingsPanel', () => ({
  InsightsSettingsPanel: () => <div data-testid="insights-panel" />,
}));
vi.mock('@/components/settings/TelemetrySettingsPanel', () => ({
  TelemetrySettingsPanel: () => <div data-testid="telemetry-panel" />,
}));
vi.mock('@/components/settings/UsagePanel', () => ({
  UsagePanel: () => <div data-testid="usage-panel" />,
}));
vi.mock('@/components/settings/DiagnoseSettingsPanel', () => ({
  DiagnoseSettingsPanel: () => <div data-testid="diagnose-panel" />,
}));
vi.mock('@/components/settings/WebSearchSettingsPanel', () => ({
  WebSearchSettingsPanel: () => <div data-testid="web-search-panel" />,
}));
vi.mock('@/components/settings/SecuritySettingsPanel', () => ({
  SecuritySettingsPanel: () => <div data-testid="security-panel" />,
}));
vi.mock('@/components/settings/SkillsSettingsPanel', () => ({
  SkillsSettingsPanel: () => <div data-testid="skills-panel" />,
}));
vi.mock('@/components/settings/McpSettingsPanel', () => ({
  McpSettingsPanel: () => <div data-testid="mcp-panel" />,
}));
vi.mock('@/components/settings/AgentsSettingsPanel', () => ({
  AgentsSettingsPanel: () => <div data-testid="agents-panel" />,
}));

const { SettingsPage } = await import('./SettingsPage');

function renderSettings(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/settings${search}`]}>
      <SettingsPage />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  save.mockClear();
  llmMounted.mockClear();
  resetI18nForTests();
});

describe('SettingsPage lazy single-page rendering & deep links', () => {
  it('mounts only General on /settings without firing LLM mount or showing misleading header save', () => {
    renderSettings();
    expect(screen.getByRole('heading', { name: 'General' })).toBeTruthy();
    expect(screen.getByTestId('settings-section-appearance')).toBeTruthy();
    expect(screen.getByTestId('settings-section-orchestration')).toBeTruthy();
    expect(screen.queryByTestId('settings-header-save')).toBeNull();
    expect(screen.queryByTestId('llm-panel')).toBeNull();
    expect(llmMounted).not.toHaveBeenCalled();
  });

  it('shows the contextual header save only on the Models (llm) subpage and triggers save', () => {
    renderSettings('?tab=llm');
    expect(screen.getByRole('heading', { name: 'Models' })).toBeTruthy();
    expect(screen.getByTestId('settings-section-llm')).toBeTruthy();
    expect(llmMounted).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('settings-header-save'));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('keeps legacy ?section=plugins, ?section=skills, ?section=mcp, and ?section=agents deep links working', () => {
    const pluginsView = renderSettings('?section=plugins');
    expect(screen.getByTestId('settings-section-agents')).toBeTruthy();
    expect(screen.queryByTestId('settings-header-save')).toBeNull();
    expect(screen.queryByTestId('settings-section-skills')).toBeNull();
    pluginsView.unmount();

    const skillsView = renderSettings('?section=skills');
    expect(screen.getByTestId('settings-section-skills')).toBeTruthy();
    expect(screen.queryByTestId('settings-section-agents')).toBeNull();
    skillsView.unmount();

    const mcpView = renderSettings('?section=plugins&tab=mcp');
    expect(screen.getByTestId('settings-section-mcp')).toBeTruthy();
    mcpView.unmount();

    const searchView = renderSettings('?section=plugins&tab=web-search');
    expect(screen.getByTestId('settings-section-web-search')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Web search' })).toBeTruthy();
    searchView.unmount();
  });

  it('translates the consolidated plugins tabs and description for the page language', () => {
    registerLocale('zh', {
      Experts: '专家',
      'Create focused assistants for recurring kinds of work.': '创建适合重复任务的专用专家。',
      Skills: '技能',
      'Give your assistants reusable instructions and workflows.': '为专家提供可复用的指令和工作流。',
      Connectors: '连接器',
      'Connect local tools and remote services to your assistants.': '将本地工具和远程服务连接到专家。',
      'Experts · Skills · Connectors': '专家 · 技能 · 连接器',
      'Create and manage the assistants, skills, and tool connections you use in chat.':
        '管理聊天中使用的专家、技能和工具连接。',
      'Capability navigation': '能力导航',
    });
    configureI18n({
      locales: ['en', 'zh'],
      defaultLocale: 'zh',
      systemLocale: 'zh-CN',
      storage: { getItem: () => null, setItem: () => undefined },
    });

    renderSettings('?section=plugins');

    expect(screen.getByRole('tab', { name: '专家' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '技能' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '连接器' })).toBeTruthy();
    expect(screen.getByText('创建适合重复任务的专用专家。')).toBeTruthy();
  });

  it('routes consolidated legacy sections (diagnose, telemetry) to their merged subpages', () => {
    const diagView = renderSettings('?section=diagnose');
    expect(screen.getByRole('heading', { name: 'Usage & diagnostics' })).toBeTruthy();
    expect(screen.getByTestId('settings-section-diagnose')).toBeTruthy();
    diagView.unmount();

    const telView = renderSettings('?section=telemetry');
    expect(screen.getByRole('heading', { name: 'Security & privacy' })).toBeTruthy();
    expect(screen.getByTestId('telemetry-panel')).toBeTruthy();
    telView.unmount();
  });

  it('translates a pack settings title for the page language', () => {
    registerLocale('zh', { 'Command line': '命令行' });
    configureI18n({
      locales: ['en', 'zh'],
      defaultLocale: 'zh',
      systemLocale: 'zh-CN',
      storage: { getItem: () => null, setItem: () => undefined },
    });
    registerPackRenderer('cli-title-test', {
      settingsPanels: [
        {
          panelId: 'cli',
          title: 'Command line',
          group: 'app',
          Component: () => <div data-testid="cli-body" />,
        },
      ],
    });
    renderSettings('?tab=cli');
    expect(screen.getByRole('heading', { name: '命令行' })).toBeTruthy();
    expect(screen.getByTestId('cli-body')).toBeTruthy();
  });
});

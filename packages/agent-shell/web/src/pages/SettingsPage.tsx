import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { LuArrowLeft } from 'react-icons/lu';
import { useNavigate, useOutletContext, useSearchParams } from 'react-router-dom';
import { hasHostBridge } from '@/lib/host-bridge';
import { useMacWindowChrome } from '@/lib/mac-window-chrome';
import { t } from '@/i18n';
import { useAppRelease } from '@/components/SidebarRelease';
import { AgentsSettingsPanel } from '@/components/settings/AgentsSettingsPanel';
import { AppearanceSettingsPanel } from '@/components/settings/AppearanceSettingsPanel';
import { AutomationSettingsPanel } from '@/components/settings/AutomationSettingsPanel';
import { MemorySettingsPanel } from '@/components/settings/MemorySettingsPanel';
import { OrchestrationSettingsPanel } from '@/components/settings/OrchestrationSettingsPanel';
import { AppUpdateSettingsPanel } from '@/components/settings/AppUpdateSettingsPanel';
import { PortableSettingsPanel } from '@/components/settings/PortableSettingsPanel';
import { PythonRunnerSettingsPanel } from '@/components/settings/PythonRunnerSettingsPanel';
import { DiagnoseSettingsPanel } from '@/components/settings/DiagnoseSettingsPanel';
import { InsightsSettingsPanel } from '@/components/settings/InsightsSettingsPanel';
import {
  LlmSettingsPanel,
  type LlmSaveUi,
  type LlmSettingsPanelHandle,
} from '@/components/settings/LlmSettingsPanel';
import { McpSettingsPanel } from '@/components/settings/McpSettingsPanel';
import { PluginsSettingsPage } from '@/components/settings/PluginsSettingsPage';
import { SecuritySettingsPanel } from '@/components/settings/SecuritySettingsPanel';
import { SkillsSettingsPanel } from '@/components/settings/SkillsSettingsPanel';
import { SettingsSaveButton } from '@/components/settings/SettingsSaveButton';
import { TelemetrySettingsPanel } from '@/components/settings/TelemetrySettingsPanel';
import { UsagePanel } from '@/components/settings/UsagePanel';
import { WebSearchSettingsPanel } from '@/components/settings/WebSearchSettingsPanel';
import {
  SettingDisclosure,
  SettingPageShell,
  SettingSection,
} from '@/components/settings/primitives';
import {
  buildSettingsNavEntries,
  resolveSettingsRoute,
} from '@/components/settings/settings-registry';
import { getPackSettingsPanels } from '@/packs/registry';
import { settingsChrome } from '@/lib/host-tools';
import type { AgentOutletContext } from '@/layouts/AgentLayout';

/**
 * `/settings` — Codex × WorkBuddy 式单页按需懒挂载设置画布：
 *   - 左侧导航栏已在 `AgentLayout` 原地切换为 `SettingsSidebar`（含搜索与返回原对话）；
 *   - 右侧主画布每次仅挂载当前 `activeTabId` 对应的单个子页，根除 14 路并发请求风暴；
 *   - 100% 兼容 `?tab=<id>` 与存量 `?section=plugins|agents|skills|mcp|llm|diagnose|...` 深链；
 *   - 撤除误导性全局顶栏保存按钮，仅在 `llm`（模型服务）子页页头提供就地凭证保存。
 */
export function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const catalog = useOutletContext<AgentOutletContext | null>();
  const release = useAppRelease();
  const llmPanelRef = useRef<LlmSettingsPanelHandle>(null);
  const [llmSaveUi, setLlmSaveUi] = useState<LlmSaveUi>({
    saving: false,
    savedOk: false,
    loading: true,
    detail: false,
  });

  const navEntries = useMemo(
    () =>
      buildSettingsNavEntries({
        hiddenNavItems: catalog?.hiddenNavItems,
        releaseVersion: release.version,
      }),
    [catalog?.hiddenNavItems, release.version],
  );

  const visibleNavEntries = useMemo(
    () => navEntries.filter((entry) => entry.showInNav !== false),
    [navEntries],
  );

  const { tabId: activeTabId, anchorId } = useMemo(
    () =>
      resolveSettingsRoute(
        searchParams,
        navEntries.map((entry) => entry.id),
      ),
    [searchParams, navEntries],
  );

  useEffect(() => {
    if (!anchorId) return;
    const target = document.getElementById(anchorId);
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [activeTabId, anchorId]);

  const previewBanner = !hasHostBridge() ? (
    <p className="rounded-agent-md border border-agent-destructive/20 bg-agent-destructive/10 p-2.5 text-xs text-agent-destructive">
      {t('Browser preview mode: no host bridge, so some settings are unavailable.')}
    </p>
  ) : null;

  const packPanels = getPackSettingsPanels();
  const activePackPanel = packPanels.find((panel) => panel.panelId === activeTabId);

  const selectMobileTab = (id: string) => {
    const next = new URLSearchParams();
    if (id !== 'general') {
      next.set('tab', id);
    }
    setSearchParams(next);
  };

  const macChrome = useMacWindowChrome();

  const withMobileChrome = (page: ReactNode) => (
    <div className="flex h-full flex-col overflow-hidden">
      {macChrome.customTitlebar ? (
        <div
          data-tauri-drag-region="deep"
          data-testid="mac-settings-titlebar"
          style={{
            minHeight: `${macChrome.titlebarHeightPx}px`,
            paddingRight:
              macChrome.mainHeaderRightClearancePx > 0
                ? `${macChrome.mainHeaderRightClearancePx}px`
                : undefined,
          }}
          className="hidden w-full shrink-0 select-none sm:block"
        />
      ) : null}
      <div
        data-tauri-drag-region={macChrome.customTitlebar ? 'deep' : undefined}
        style={
          macChrome.customTitlebar
            ? {
                paddingLeft:
                  macChrome.enabled && !macChrome.fullscreen
                    ? `${macChrome.trafficLightClearancePx}px`
                    : undefined,
                paddingRight:
                  macChrome.mainHeaderRightClearancePx > 0
                    ? `${macChrome.mainHeaderRightClearancePx}px`
                    : undefined,
              }
            : undefined
        }
        className="flex flex-col gap-2 border-b border-agent-border/60 bg-agent-canvas px-4 py-2.5 sm:hidden"
      >
        <button
          type="button"
          data-testid="settings-mobile-back"
          onClick={() => (catalog?.onExitSettings ? catalog.onExitSettings() : navigate('/agent'))}
          className="inline-flex w-fit items-center gap-1.5 text-xs font-medium text-agent-muted-foreground hover:text-agent-foreground"
        >
          <LuArrowLeft className="h-3.5 w-3.5" />
          <span>{t('Back to chat')}</span>
        </button>
        <div
          role="tablist"
          aria-label={t('Settings navigation')}
          className="flex items-center gap-1 overflow-x-auto pb-0.5"
        >
          {visibleNavEntries.map((entry) => {
            const active = entry.id === activeTabId;
            return (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`settings-mobile-tab-${entry.id}`}
                onClick={() => selectMobileTab(entry.id)}
                className={[
                  'h-7 shrink-0 rounded-full px-2.5 text-xs font-medium transition-colors',
                  active
                    ? 'bg-agent-foreground text-agent-canvas'
                    : 'bg-agent-muted/60 text-agent-muted-foreground hover:text-agent-foreground',
                ].join(' ')}
              >
                {t(entry.label)}
              </button>
            );
          })}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">{page}</div>
    </div>
  );

  if (activePackPanel) {
    return withMobileChrome(
      <SettingPageShell
        title={t(activePackPanel.title)}
        description={activePackPanel.description ? t(activePackPanel.description) : undefined}
        banner={previewBanner}
        testId={`settings-section-${activePackPanel.panelId}`}
      >
        <activePackPanel.Component />
      </SettingPageShell>,
    );
  }

  const pageBody = (() => {
  switch (activeTabId) {
    case 'llm':
      return (
        <SettingPageShell
          title={t('Models')}
          description={t(
            'Save provider connections and choose which ones appear in chat.',
          )}
          banner={previewBanner}
          testId="settings-section-llm"
          headerAction={
            llmSaveUi.detail ? (
            <SettingsSaveButton
              testId="settings-header-save"
              saving={llmSaveUi.saving}
              savedOk={llmSaveUi.savedOk}
              disabled={llmSaveUi.saving || llmSaveUi.loading}
              onClick={() => void llmPanelRef.current?.save()}
            />
            ) : undefined
          }
        >
          <LlmSettingsPanel
            ref={llmPanelRef}
            showFooterSave={false}
            collapseAdvanced
            connectionRoute={searchParams.get('connection')}
            onNavigate={(route) => {
              const next = new URLSearchParams(searchParams);
              if (route) next.set('connection', route);
              else next.delete('connection');
              setSearchParams(next, { replace: true });
            }}
            onSaveUiChange={setLlmSaveUi}
          />
        </SettingPageShell>
      );

    case 'plugins':
      return (
        <PluginsSettingsPage
          initialTab={searchParams.get('tab') ?? undefined}
          banner={previewBanner}
          onCatalogChange={catalog?.refreshAgents}
        />
      );

    case 'agents':
      return (
        <SettingPageShell
          title={t('Agents')}
          description={t('Create and customize role prompts, skills, and tool permissions.')}
          width="wide"
          banner={previewBanner}
          testId="settings-section-agents"
        >
          <AgentsSettingsPanel onCatalogChange={catalog?.refreshAgents} />
        </SettingPageShell>
      );

    case 'skills':
      return (
        <SettingPageShell
          title={t('Skills')}
          description={t('Import local skill folders and inspect loaded workspace skills.')}
          width="wide"
          banner={previewBanner}
          testId="settings-section-skills"
        >
          <SkillsSettingsPanel />
        </SettingPageShell>
      );

    case 'mcp':
      return (
        <SettingPageShell
          title={t('MCP servers')}
          description={t('Connect local stdio or remote Streamable HTTP MCP tool servers.')}
          width="wide"
          banner={previewBanner}
          testId="settings-section-mcp"
        >
          <McpSettingsPanel />
        </SettingPageShell>
      );

    case 'web-search':
      return (
        <SettingPageShell
          title={t('Web search')}
          description={t('Choose free DuckDuckGo search or configure a Tavily API key.')}
          banner={previewBanner}
          testId="settings-section-web-search"
        >
          <WebSearchSettingsPanel />
        </SettingPageShell>
      );

    case 'memory': {
      const rawScope = searchParams.get('scope');
      const initialScope =
        rawScope === 'user' || rawScope === 'workspace' || rawScope === 'tenant'
          ? rawScope
          : undefined;
      const paramWorkspaceId = searchParams.get('workspaceId')?.trim() || undefined;
      const latestChatProjectId = catalog?.chats?.[0]?.projectId ?? undefined;
      return (
        <SettingPageShell
          title={t('Memory')}
          description={t('Manage automatic memory mode, personal notes, and project rules.')}
          width="wide"
          banner={previewBanner}
          testId="settings-section-memory"
        >
          <MemorySettingsPanel
            initialScope={initialScope}
            workspaceId={paramWorkspaceId ?? 'default'}
            defaultProjectId={paramWorkspaceId ? undefined : latestChatProjectId}
          />
        </SettingPageShell>
      );
    }

    case 'automation': {
      const paramProjectId = searchParams.get('projectId')?.trim() || undefined;
      const latestChatProjectId = catalog?.chats?.[0]?.projectId ?? undefined;
      return (
        <SettingPageShell
          title={t('Schedules & hooks')}
          description={t(
            'Manage recurring Cron tasks, delayed runs, and lifecycle event hooks.',
          )}
          width="wide"
          banner={previewBanner}
          testId="settings-section-automation"
        >
          <AutomationSettingsPanel
            defaultProjectId={paramProjectId ?? latestChatProjectId}
          />
        </SettingPageShell>
      );
    }

    case 'usage':
      return (
        <SettingPageShell
          title={t('Usage & diagnostics')}
          description={t('Inspect token consumption, estimated cost, and gateway connectivity.')}
          width="wide"
          banner={previewBanner}
          testId="settings-page-usage"
        >
          {settingsChrome('usage') && (
            <SettingSection
              title={t('Usage and cost')}
              divided={false}
              testId="settings-section-usage"
            >
              <UsagePanel />
            </SettingSection>
          )}
          {settingsChrome('diagnose') && (
            <SettingSection
              id="diagnose"
              title={t('Connection diagnostics')}
              divided={false}
              testId="settings-section-diagnose"
            >
              <DiagnoseSettingsPanel />
            </SettingSection>
          )}
        </SettingPageShell>
      );

    case 'security':
      return (
        <SettingPageShell
          title={t('Security & privacy')}
          description={t(
            'Review process sandbox isolation, data sharing consent, and OTLP telemetry.',
          )}
          banner={previewBanner}
          testId="settings-page-security"
        >
          {settingsChrome('security') && (
            <SettingSection
              title={t('Sidecar process sandbox')}
              divided={false}
              testId="settings-section-security"
            >
              <SecuritySettingsPanel />
            </SettingSection>
          )}
          {settingsChrome('insights') && (
            <SettingSection
              id="insights"
              title={t('Help improve the product')}
              divided={false}
              testId="settings-section-insights"
            >
              <InsightsSettingsPanel />
            </SettingSection>
          )}
          {settingsChrome('telemetry') && (
            <SettingDisclosure
              id="telemetry"
              title={t('Telemetry (OTLP)')}
              summary="OTLP/HTTP"
              defaultOpen={anchorId === 'telemetry'}
              testId="settings-section-telemetry"
            >
              <TelemetrySettingsPanel />
            </SettingDisclosure>
          )}
        </SettingPageShell>
      );

    case 'portable':
      return (
        <SettingPageShell
          title={t('Data & migration')}
          description={t('Export or import configuration bundles and conversation archives.')}
          banner={previewBanner}
          testId="settings-section-portable"
        >
          <PortableSettingsPanel />
        </SettingPageShell>
      );

    case 'about':
      return (
        <SettingPageShell
          title={t('About')}
          description={t('Check application version, release notes, and software updates.')}
          banner={previewBanner}
          testId="settings-section-about"
        >
          <AppUpdateSettingsPanel showFallbackBrand />
        </SettingPageShell>
      );

    case 'general':
    default:
      return (
        <SettingPageShell
          title={t('General')}
          description={t(
            'Manage language, appearance, interface size, thinking display, and multi-agent collaboration.',
          )}
          banner={previewBanner}
          testId="settings-page-general"
        >
          {settingsChrome('appearance') && (
            <div id="appearance" data-testid="settings-section-appearance">
              <AppearanceSettingsPanel />
            </div>
          )}
          <div id="orchestration" data-testid="settings-section-orchestration">
            <OrchestrationSettingsPanel />
          </div>
          {hasHostBridge() && (
            <div id="python-runner">
              <PythonRunnerSettingsPanel />
            </div>
          )}
        </SettingPageShell>
      );
  }
  })();

  return withMobileChrome(pageBody);
}

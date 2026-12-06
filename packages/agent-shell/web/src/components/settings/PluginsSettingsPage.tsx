import { useState, type ReactNode } from 'react';
import { LuBlocks, LuBot, LuPlug } from 'react-icons/lu';
import { t } from '@/i18n';
import { AgentsSettingsPanel } from './AgentsSettingsPanel';
import { McpSettingsPanel } from './McpSettingsPanel';
import { SkillsSettingsPanel } from './SkillsSettingsPanel';
import { WebSearchSettingsPanel } from './WebSearchSettingsPanel';

/** The three capability areas shown in the WorkBuddy-style workbench. */
type CapabilityTab = 'agents' | 'skills' | 'connectors';

function getCapabilityTabs(): Array<{
  id: CapabilityTab;
  label: string;
  description: string;
  Icon: typeof LuBot;
}> {
  return [
    {
      id: 'agents',
      label: t('Experts'),
      description: t('Create focused assistants for recurring kinds of work.'),
      Icon: LuBot,
    },
    {
      id: 'skills',
      label: t('Skills'),
      description: t('Give your assistants reusable instructions and workflows.'),
      Icon: LuBlocks,
    },
    {
      id: 'connectors',
      label: t('Connectors'),
      description: t('Connect local tools and remote services to your assistants.'),
      Icon: LuPlug,
    },
  ];
}

function resolveInitialTab(tab: string | undefined): CapabilityTab {
  if (tab === 'skills') return 'skills';
  if (tab === 'mcp' || tab === 'web-search' || tab === 'connectors') return 'connectors';
  return 'agents';
}

/**
 * Workbench for user-facing assistant capabilities.
 *
 * The URL keeps the existing settings routes for deep links. The workbench
 * itself uses one short tab set so users can move between experts, skills,
 * and connectors without returning to the general settings navigation.
 */
export function PluginsSettingsPage({
  initialTab,
  banner,
  onCatalogChange,
}: {
  initialTab?: string;
  banner?: ReactNode;
  onCatalogChange?: () => Promise<void> | void;
}) {
  const capabilityTabs = getCapabilityTabs();
  const [activeTab, setActiveTab] = useState<CapabilityTab>(() => resolveInitialTab(initialTab));

  return (
    <div className="mx-auto flex h-full w-full max-w-5xl flex-col overflow-hidden px-6 py-6">
      {banner}
      <header className="shrink-0 border-b border-agent-border/60 pb-5">
        <h1 className="text-xl font-semibold tracking-tight text-agent-foreground">
          {t('Experts · Skills · Connectors')}
        </h1>
        <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-agent-muted-foreground">
          {t('Create and manage the assistants, skills, and tool connections you use in chat.')}
        </p>
      </header>

      <nav
        aria-label={t('Capability navigation')}
        className="flex shrink-0 items-center gap-1 border-b border-agent-border/60 py-3"
      >
        {capabilityTabs.map(({ id, label, Icon }) => {
          const active = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`plugins-tab-${id}`}
              onClick={() => setActiveTab(id)}
              className={[
                'inline-flex h-9 items-center gap-2 rounded-full px-3.5 text-sm transition-colors',
                active
                  ? 'bg-agent-foreground text-agent-canvas'
                  : 'text-agent-muted-foreground hover:bg-agent-foreground/6 hover:text-agent-foreground',
              ].join(' ')}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span>{label}</span>
            </button>
          );
        })}
      </nav>

      <div className="min-h-0 flex-1 overflow-y-auto py-6">
        <div className="mb-5">
          <h2 className="text-base font-semibold text-agent-foreground">
            {capabilityTabs.find((tab) => tab.id === activeTab)?.label}
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-agent-muted-foreground">
            {capabilityTabs.find((tab) => tab.id === activeTab)?.description}
          </p>
        </div>

        {activeTab === 'agents' ? (
          <div data-testid="settings-section-agents">
            <AgentsSettingsPanel onCatalogChange={onCatalogChange} />
          </div>
        ) : activeTab === 'skills' ? (
          <div data-testid="settings-section-skills">
            <SkillsSettingsPanel />
          </div>
        ) : (
          <div className="space-y-8">
            <section data-testid="settings-section-mcp">
              <div className="mb-3">
                <h3 className="text-sm font-semibold text-agent-foreground">
                  {t('MCP connectors')}
                </h3>
                <p className="mt-1 text-xs text-agent-muted-foreground">
                  {t('Connect local processes or remote MCP services and make their tools available in chat.')}
                </p>
              </div>
              <McpSettingsPanel />
            </section>
            <section
              className="border-t border-agent-border/60 pt-6"
              data-testid="settings-section-web-search"
            >
              <div className="mb-3">
                <h3 className="text-sm font-semibold text-agent-foreground">
                  {t('Web search connector')}
                </h3>
                <p className="mt-1 text-xs text-agent-muted-foreground">
                  {t('Choose a search service for tasks that need current information.')}
                </p>
              </div>
              <WebSearchSettingsPanel />
            </section>
          </div>
        )}
      </div>
    </div>
  );
}

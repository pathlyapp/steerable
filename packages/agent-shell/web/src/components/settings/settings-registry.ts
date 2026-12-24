import type { ComponentType } from 'react';
import {
  LuBlocks,
  LuBookOpen,
  LuBot,
  LuChartBar,
  LuClock,
  LuCpu,
  LuDownload,
  LuInfo,
  LuPlug,
  LuSearch,
  LuSettings,
  LuShieldCheck,
  LuSlidersHorizontal,
} from 'react-icons/lu';
import { t } from '@/i18n';
import { settingsChrome } from '@/lib/host-tools';
import { isPortableEnabled } from '@/lib/portable';
import {
  getPackSettingsPanels,
  type PackSettingsPanelContribution,
  type SettingsNavGroup,
} from '@/packs/registry';

export interface SettingsNavEntry {
  readonly id: string;
  readonly group: SettingsNavGroup;
  readonly label: string;
  readonly description?: string;
  readonly badge?: string;
  readonly keywords: readonly string[];
  readonly matchHint?: string;
  readonly showInNav?: boolean;
  readonly Icon: ComponentType<{ className?: string }>;
}

export interface SettingsNavSection {
  readonly group: SettingsNavGroup;
  readonly title: string;
  readonly items: readonly SettingsNavEntry[];
}

export interface ResolvedSettingsRoute {
  readonly tabId: string;
  readonly anchorId: string | null;
}

const PLUGIN_PRIORITY_IDS = ['plugins', 'agents', 'skills', 'mcp', 'web-search'] as const;

const LEGACY_SECTION_ALIASES: Record<string, { tabId: string; anchorId: string | null }> = {
  appearance: { tabId: 'general', anchorId: 'appearance' },
  orchestration: { tabId: 'general', anchorId: 'orchestration' },
  'python-runner': { tabId: 'general', anchorId: 'python-runner' },
  schedules: { tabId: 'automation', anchorId: 'schedules' },
  hooks: { tabId: 'automation', anchorId: 'hooks' },
  diagnose: { tabId: 'usage', anchorId: 'diagnose' },
  insights: { tabId: 'security', anchorId: 'insights' },
  telemetry: { tabId: 'security', anchorId: 'telemetry' },
  update: { tabId: 'about', anchorId: null },
};

export function settingsGroupTitle(group: SettingsNavGroup): string {
  switch (group) {
    case 'app':
      return t('App');
    case 'capabilities':
      return t('Capabilities');
    case 'data-security':
      return t('Data & privacy');
  }
}

export interface BuildSettingsNavOptions {
  readonly hiddenNavItems?: readonly string[];
  readonly releaseVersion?: string | null;
  readonly packPanels?: readonly PackSettingsPanelContribution[];
}

export function buildSettingsNavEntries(
  options: BuildSettingsNavOptions = {},
): SettingsNavEntry[] {
  const hiddenSet = new Set(options.hiddenNavItems ?? []);
  const packs = options.packPanels ?? getPackSettingsPanels();
  const entries: SettingsNavEntry[] = [];

  const pushPackPanels = (targetGroup: SettingsNavGroup) => {
    for (const panel of packs) {
      const group = panel.group ?? 'capabilities';
      if (group !== targetGroup) continue;
      if (hiddenSet.has(panel.panelId)) continue;
      entries.push({
        id: panel.panelId,
        group,
        label: t(panel.title),
        description: panel.description ? t(panel.description) : undefined,
        keywords: (panel.keywords ?? []).map((kw) => t(kw)),
        Icon: panel.Icon ?? LuSettings,
      });
    }
  };

  // ── 1. App ──────────────────────────────────────────────────────────
  entries.push({
    id: 'general',
    group: 'app',
    label: t('General'),
    description: t(
      'Manage language, appearance, interface size, thinking display, and multi-agent collaboration.',
    ),
    keywords: [
      t('Interface'),
      t('Language'),
      t('Theme'),
      t('Night mode'),
      t('Light'),
      t('Dark'),
      t('Follow system'),
      t('Interface size'),
      t('Interface zoom'),
      t('Font size'),
      t('Show thinking'),
      t('Orchestration'),
      t('Multi-agent orchestration (Fork-Join)'),
      t('Python code runner'),
      'locale',
      'zoom',
      'dark',
      'theme',
      'thinking',
      'python',
    ],
    Icon: LuSlidersHorizontal,
  });
  pushPackPanels('app');

  const pluginsAvailable =
    (!hiddenSet.has('agents') && settingsChrome('agents')) ||
    (!hiddenSet.has('skills') && settingsChrome('skills')) ||
    (!hiddenSet.has('mcp') && settingsChrome('mcp')) ||
    (!hiddenSet.has('web-search') && settingsChrome('web-search'));

  // ── 2. Capabilities ─────────────────────────────────────────────────
  if (!hiddenSet.has('plugins') && pluginsAvailable) {
    entries.push({
      id: 'plugins',
      group: 'capabilities',
      label: t('Experts · Skills · Connectors'),
      description: t('Create and manage the assistants, skills, and tool connections you use in chat.'),
      keywords: [
        t('Experts'),
        t('Skills'),
        t('Connectors'),
        t('Plugins'),
        t('MCP servers'),
        'stdio',
        'Streamable HTTP',
        'Claude Desktop',
        'DuckDuckGo',
        'Tavily',
      ],
      Icon: LuBlocks,
    });
  }
  if (!hiddenSet.has('llm') && settingsChrome('llm')) {
    entries.push({
      id: 'llm',
      group: 'capabilities',
      label: t('Models'),
      description: t('Save provider connections and choose which ones appear in chat.'),
      keywords: [
        t('Local model settings'),
        t('Provider'),
        'API Key',
        'Base URL',
        'Temperature',
        t('Vendor parameter presets'),
        t('Advanced compatibility flags (optional)'),
        t('Token budget limit'),
        t('Timeouts'),
      ],
      Icon: LuCpu,
    });
  }
  if (!hiddenSet.has('agents') && settingsChrome('agents')) {
    entries.push({
      id: 'agents',
      group: 'capabilities',
      label: t('Agents'),
      description: t('Create and customize role prompts, skills, and tool permissions.'),
      keywords: [t('New agent'), t('Existing agents'), t('Tool permissions'), 'prompt'],
      showInNav: false,
      Icon: LuBot,
    });
  }
  if (!hiddenSet.has('skills') && settingsChrome('skills')) {
    entries.push({
      id: 'skills',
      group: 'capabilities',
      label: t('Skills'),
      description: t('Import local skill folders and inspect loaded workspace skills.'),
      keywords: [t('Skills'), t('Local skills'), t('Loaded skills'), t('Import local skill directory')],
      showInNav: false,
      Icon: LuBlocks,
    });
  }
  if (!hiddenSet.has('mcp') && settingsChrome('mcp')) {
    entries.push({
      id: 'mcp',
      group: 'capabilities',
      label: t('MCP servers'),
      description: t('Connect local stdio or remote Streamable HTTP MCP tool servers.'),
      keywords: ['MCP', t('Add MCP server manually'), 'stdio', 'Streamable HTTP', 'Claude Desktop'],
      showInNav: false,
      Icon: LuPlug,
    });
  }
  if (!hiddenSet.has('web-search') && settingsChrome('web-search')) {
    entries.push({
      id: 'web-search',
      group: 'capabilities',
      label: t('Web search'),
      description: t('Choose free DuckDuckGo search or configure a Tavily API key.'),
      keywords: [t('Search backend'), 'DuckDuckGo', 'Tavily', t('Free')],
      showInNav: false,
      Icon: LuSearch,
    });
  }
  if (!hiddenSet.has('memory')) {
    entries.push({
      id: 'memory',
      group: 'capabilities',
      label: t('Memory'),
      description: t('Manage automatic memory mode, personal notes, and project rules.'),
      keywords: [t('Personal memory'), t('Project memory'), 'MEMORY.md'],
      Icon: LuBookOpen,
    });
  }
  if (!hiddenSet.has('automation')) {
    entries.push({
      id: 'automation',
      group: 'capabilities',
      label: t('Schedules & hooks'),
      description: t(
        'Manage recurring Cron tasks, delayed runs, and lifecycle event hooks.',
      ),
      keywords: [
        t('Scheduled tasks'),
        t('Lifecycle hooks'),
        'cron',
        'schedule',
        'hooks',
        'SessionStart',
        'PreToolUse',
        'PostToolUse',
      ],
      Icon: LuClock,
    });
  }
  pushPackPanels('capabilities');

  // ── 3. Data & privacy ───────────────────────────────────────────────
  if (
    (!hiddenSet.has('usage') && settingsChrome('usage')) ||
    (!hiddenSet.has('diagnose') && settingsChrome('diagnose'))
  ) {
    entries.push({
      id: 'usage',
      group: 'data-security',
      label: t('Usage & diagnostics'),
      description: t('Inspect token consumption, estimated cost, and gateway connectivity.'),
      keywords: [
        t('Usage and cost'),
        t('Connection diagnostics'),
        t('Total tokens'),
        t('Estimated cost'),
        t('Detected proxy settings'),
        'proxy',
        'DNS',
        'TLS',
      ],
      Icon: LuChartBar,
    });
  }
  if (
    (!hiddenSet.has('security') && settingsChrome('security')) ||
    (!hiddenSet.has('insights') && settingsChrome('insights')) ||
    (!hiddenSet.has('telemetry') && settingsChrome('telemetry'))
  ) {
    entries.push({
      id: 'security',
      group: 'data-security',
      label: t('Security & privacy'),
      description: t('Review process sandbox isolation, data sharing consent, and OTLP telemetry.'),
      keywords: [
        t('Security'),
        t('Sidecar process sandbox'),
        t('Help improve the product'),
        t('Telemetry (OTLP)'),
        'sandbox',
        'seatbelt',
        'egress',
        'privacy',
        'otlp',
      ],
      Icon: LuShieldCheck,
    });
  }
  if (!hiddenSet.has('portable') && isPortableEnabled()) {
    entries.push({
      id: 'portable',
      group: 'data-security',
      label: t('Data & migration'),
      description: t('Export or import configuration bundles and conversation archives.'),
      keywords: [
        t('Backup and migration'),
        t('Export config'),
        t('Import config'),
        t('Export chats'),
        t('Import chats'),
      ],
      Icon: LuDownload,
    });
  }
  pushPackPanels('data-security');

  entries.push({
    id: 'about',
    group: 'data-security',
    label: t('About'),
    description: t('Check application version, release notes, and software updates.'),
    badge: options.releaseVersion ? `v${options.releaseVersion}` : undefined,
    keywords: [t('Software update'), t('Current version'), 'version', 'update'],
    Icon: LuInfo,
  });

  return entries;
}

export function groupSettingsNavEntries(
  entries: readonly SettingsNavEntry[],
): SettingsNavSection[] {
  const order: SettingsNavGroup[] = ['app', 'capabilities', 'data-security'];
  const sections: SettingsNavSection[] = [];
  for (const group of order) {
    const items = entries.filter((item) => item.group === group && item.showInNav !== false);
    if (items.length > 0) {
      sections.push({
        group,
        title: settingsGroupTitle(group),
        items,
      });
    }
  }
  return sections;
}

/**
 * 统一解析 `/settings` 的 `?tab=` 与存量 `?section=` 深链。
 */
export function resolveSettingsRoute(
  searchParams: URLSearchParams,
  availableIds: readonly string[],
): ResolvedSettingsRoute {
  const fallbackTab = availableIds[0] ?? 'general';
  if (availableIds.length === 0) {
    return { tabId: 'general', anchorId: null };
  }

  const hasId = (id: string) => availableIds.includes(id);

  const tryResolveToken = (raw: string | null): ResolvedSettingsRoute | null => {
    if (!raw) return null;
    const alias = LEGACY_SECTION_ALIASES[raw];
    if (alias && hasId(alias.tabId)) {
      return alias;
    }
    if (hasId(raw)) {
      return { tabId: raw, anchorId: null };
    }
    return null;
  };

  const rawTab = searchParams.get('tab');
  const rawSection = searchParams.get('section');

  // 1. 显式 ?tab=<id> 最高优先（同时覆盖 ?section=plugins&tab=skills）
  const fromTab = tryResolveToken(rawTab);
  if (fromTab) return fromTab;

  // 2. ?section=plugins（无有效 tab）：定位至首个已启用的扩展能力页
  if (rawSection === 'plugins') {
    const firstPlugin = PLUGIN_PRIORITY_IDS.find((id) => hasId(id));
    if (firstPlugin) {
      return { tabId: firstPlugin, anchorId: null };
    }
  }

  // 3. 存量单段 ?section=<id>（如 ?section=skills / ?section=llm / ?section=diagnose）
  const fromSection = tryResolveToken(rawSection);
  if (fromSection) return fromSection;

  // 4. 缺省或未知参数：安全落到 general（或首个可用页）
  return {
    tabId: hasId('general') ? 'general' : fallbackTab,
    anchorId: null,
  };
}

/**
 * 按关键字实时筛选左侧设置子页；若命中隐藏关键词则返回带 `matchHint` 的条目。
 */
export function filterSettingsEntries(
  entries: readonly SettingsNavEntry[],
  rawQuery: string,
): SettingsNavEntry[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [...entries];

  const matched: SettingsNavEntry[] = [];
  for (const entry of entries) {
    if (entry.showInNav === false) continue;
    if (entry.label.toLowerCase().includes(query)) {
      matched.push(entry);
      continue;
    }
    const matchedKeyword = entry.keywords.find((kw) => kw.toLowerCase().includes(query));
    if (matchedKeyword) {
      matched.push({ ...entry, matchHint: matchedKeyword });
      continue;
    }
    if (entry.description?.toLowerCase().includes(query)) {
      matched.push({ ...entry, matchHint: entry.description });
    }
  }
  return matched;
}

import { useMemo, useRef, useState } from 'react';
import { LuArrowLeft, LuSearch, LuX } from 'react-icons/lu';
import { t } from '@/i18n';
import { getHostBridge } from '@/lib/host-bridge';
import { useMacWindowChrome } from '@/lib/mac-window-chrome';
import {
  filterSettingsEntries,
  groupSettingsNavEntries,
  type SettingsNavEntry,
} from './settings-registry';

export interface SettingsSidebarProps {
  readonly entries: readonly SettingsNavEntry[];
  readonly activeTabId: string;
  readonly onSelectTab: (tabId: string) => void;
  readonly onBack: () => void;
}

function detectMacPlatform(): boolean {
  const hostPlatform = getHostBridge()?.platform;
  if (hostPlatform) return hostPlatform === 'darwin';
  if (typeof navigator !== 'undefined') {
    return /mac/i.test(navigator.platform || navigator.userAgent || '');
  }
  return false;
}

/**
 * `/settings` 激活时原地替换主会话侧边栏的 Codex 式设置导航栏：
 *   - 顶部提供 `← 返回对话`（支持 `⌘,` / `Ctrl+,` 往返）；
 *   - 内置实时搜索框（匹配标题、描述与隐藏别名词条，支持上下键与回车）；
 *   - 下方按「应用 · 能力与扩展 · 数据与安全」三级语义分组展示。
 */
export function SettingsSidebar({
  entries,
  activeTabId,
  onSelectTab,
  onBack,
}: SettingsSidebarProps) {
  const [query, setQuery] = useState('');
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const isMac = detectMacPlatform();
  const macChrome = useMacWindowChrome();
  const shortcutLabel = isMac ? '⌘,' : 'Ctrl+,';

  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;

  const filteredEntries = useMemo(
    () => filterSettingsEntries(entries, query),
    [entries, query],
  );

  const groupedSections = useMemo(
    () => groupSettingsNavEntries(entries),
    [entries],
  );

  const clampedHighlight =
    filteredEntries.length === 0
      ? -1
      : Math.min(highlightedIdx, filteredEntries.length - 1);

  const renderNavButton = (item: SettingsNavEntry, isKeyboardHighlighted = false) => {
    const isActive = item.id === activeTabId;
    return (
      <button
        key={item.id}
        type="button"
        aria-current={isActive ? 'page' : undefined}
        data-testid={`settings-nav-item-${item.id}`}
        onClick={() => onSelectTab(item.id)}
        className={[
          'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors',
          isActive
            ? 'bg-agent-foreground/10 font-medium text-agent-foreground'
            : isKeyboardHighlighted
              ? 'bg-agent-foreground/6 text-agent-foreground'
              : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
        ].join(' ')}
      >
        <item.Icon
          className={`h-3.5 w-3.5 shrink-0 ${
            isActive ? 'text-agent-foreground' : 'text-agent-muted-foreground'
          }`}
        />
        <div className="min-w-0 flex-1">
          <div className="truncate">{item.label}</div>
          {isSearching && item.matchHint ? (
            <div className="truncate text-[0.625rem] font-normal text-agent-muted-foreground">
              {item.matchHint}
            </div>
          ) : null}
        </div>
        {item.badge ? (
          <span className="shrink-0 font-mono text-[0.625rem] tabular-nums text-agent-muted-foreground/80">
            {item.badge}
          </span>
        ) : null}
      </button>
    );
  };

  return (
    <aside
      data-testid="settings-side-nav"
      aria-label={t('Settings section navigation')}
      className="flex h-full w-full flex-col border-r border-agent-border/60 bg-agent-muted/70 backdrop-blur-md select-none"
    >
      {/* ───── 返回原对话顶栏 ───── */}
      {macChrome.enabled && !macChrome.fullscreen ? (
        <div
          data-tauri-drag-region="deep"
          data-testid="mac-settings-sidebar-titlebar"
          style={{
            minHeight: `${macChrome.titlebarHeightPx}px`,
            paddingLeft: `${macChrome.trafficLightClearancePx}px`,
          }}
          className="shrink-0"
        />
      ) : null}
      <div
        data-tauri-drag-region={macChrome.customTitlebar ? 'deep' : undefined}
        style={
          macChrome.isWindows
            ? { minHeight: `${macChrome.titlebarHeightPx}px` }
            : undefined
        }
        className={`flex ${macChrome.enabled && !macChrome.fullscreen ? 'h-9' : 'h-11'} shrink-0 items-center justify-between px-2.5`}
      >
        <button
          type="button"
          data-testid="settings-back"
          onClick={onBack}
          title={`${t('Back to chat')} (${shortcutLabel})`}
          className="group/back inline-flex h-7 items-center gap-1.5 rounded-full px-2 text-xs font-medium text-agent-muted-foreground transition-colors hover:bg-agent-foreground/6 hover:text-agent-foreground"
        >
          <LuArrowLeft className="h-3.5 w-3.5 shrink-0 transition-transform group-hover/back:-translate-x-0.5" />
          <span>{t('Back to chat')}</span>
        </button>
        <kbd
          aria-hidden="true"
          className="px-1.5 font-sans text-[0.625rem] text-agent-muted-foreground/60"
        >
          {shortcutLabel}
        </kbd>
      </div>

      {/* ───── 标题 + 搜索框 ───── */}
      <div className="shrink-0 space-y-2 px-2.5 pb-2">
        <div className="px-2 text-sm font-semibold tracking-tight text-agent-foreground">
          {t('Settings')}
        </div>
        <div className="group/search relative flex h-7 w-full items-center rounded-full bg-agent-canvas/70 px-2.5 text-xs text-agent-muted-foreground ring-1 ring-inset ring-agent-border/60 transition-colors focus-within:bg-agent-canvas focus-within:text-agent-foreground focus-within:ring-agent-border">
          <LuSearch
            className="mr-1.5 h-3.5 w-3.5 shrink-0 text-agent-muted-foreground"
            aria-hidden="true"
          />
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setHighlightedIdx(0);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                if (query) {
                  setQuery('');
                  setHighlightedIdx(0);
                } else {
                  searchInputRef.current?.blur();
                  onBack();
                }
                return;
              }
              if (event.key === 'ArrowDown') {
                if (filteredEntries.length === 0) return;
                event.preventDefault();
                setHighlightedIdx((prev) => (prev + 1) % filteredEntries.length);
                return;
              }
              if (event.key === 'ArrowUp') {
                if (filteredEntries.length === 0) return;
                event.preventDefault();
                setHighlightedIdx((prev) =>
                  prev <= 0 ? filteredEntries.length - 1 : prev - 1,
                );
                return;
              }
              if (event.key === 'Enter' && isSearching && clampedHighlight >= 0) {
                event.preventDefault();
                const target = filteredEntries[clampedHighlight];
                if (target) onSelectTab(target.id);
              }
            }}
            placeholder={t('Search settings…')}
            aria-label={t('Search settings…')}
            data-testid="settings-search-input"
            className="w-full min-w-0 bg-transparent text-xs text-agent-foreground placeholder:text-agent-muted-foreground focus:outline-none [&::-webkit-search-cancel-button]:hidden"
          />
          {query ? (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                setHighlightedIdx(0);
                searchInputRef.current?.focus();
              }}
              aria-label={t('Clear search')}
              data-testid="settings-search-clear"
              className="-mr-1 ml-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-agent-muted-foreground hover:bg-agent-foreground/10 hover:text-agent-foreground"
            >
              <LuX className="h-3 w-3" />
            </button>
          ) : null}
        </div>
      </div>

      {/* ───── 三级语义分组树 / 搜索结果 ───── */}
      <nav
        aria-label={t('Settings')}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2.5 pb-3 pt-1"
      >
        {isSearching ? (
          filteredEntries.length === 0 ? (
            <p
              data-testid="settings-search-empty"
              className="px-2 py-4 text-center text-xs text-agent-muted-foreground"
            >
              {t('No matching settings')}
            </p>
          ) : (
            <div className="space-y-0.5">
              {filteredEntries.map((item, idx) =>
                renderNavButton(item, idx === clampedHighlight),
              )}
            </div>
          )
        ) : (
          groupedSections.map((section) => (
            <div key={section.group} className="space-y-0.5">
              <div className="px-2.5 pb-1 pt-1 text-[0.6875rem] font-medium text-agent-muted-foreground/80">
                {section.title}
              </div>
              {section.items.map((item) => renderNavButton(item))}
            </div>
          ))
        )}
      </nav>
    </aside>
  );
}

export default SettingsSidebar;

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LuChevronDown, LuKeyRound, LuRefreshCw, LuSettings } from 'react-icons/lu';
import { ModelCapabilityChips } from '@/components/settings/ModelCapabilityChips';
import {
  getLlmModels,
  getLlmSettings,
  getLlmSettingsDocument,
  LLM_SETTINGS_CHANGED_EVENT,
  type GatewayModelCatalog,
  type GatewayModelEntry,
} from '@/lib/local-api';
import { t } from '@/i18n';

const SETTINGS_CHANGED_EVENT = LLM_SETTINGS_CHANGED_EVENT ?? 'steerable:llm-settings-changed';

/**
 * ModelPicker — 聊天输入框的模型/档位选择器。
 *
 * 数据源是网关活目录（`GET /api/v2/llm/models` → sidecar `models.list`）：
 * 网关真正接受的 id，经 models.dev 能力表 join 出 reasoning 档位。目录
 * 只做发现、不做路由白名单——设置里的模型即使不在目录里也照常显示、
 * 照常可发（capabilities: 'unknown' 只是没有档位可选）。
 *
 * 目录状态按载荷如实披露：live 不标；stale 标「缓存」；offline 标
 * 「目录不可用」（此时选择器仍可用，只是没有目录行）。
 *
 * 选择语义：model 为 null = 跟随全局设置（LocalLlmSettingsModal）；
 * effort 为 null = 自动（厂商预制/服务端默认）。显式选择的档位随每轮
 * 请求下发，sidecar 严格校验——模型不支持的档位在流启动时就报错，
 * 不会静默丢弃。
 */

export interface ModelPickerProps {
  /** 当前每轮覆盖的模型；null = 跟随全局设置。 */
  model: string | null;
  /** 当前每轮选中的连接。和 onSelectConnectionModel 一起出现时按连接分组。 */
  connectionId?: string | null;
  /** 当前每轮 reasoning 档位；null = 自动。 */
  reasoningEffort: string | null;
  onSelectModel: (model: string | null) => void;
  onSelectConnectionModel?: (value: { connectionId: string; model: string } | null) => void;
  onSelectEffort: (effort: string | null) => void;
  /** 打开 LLM 设置弹窗。 */
  onOpenSettings?: (mode: 'manual' | 'onboarding') => void;
  /** 当前模型尚无可用凭据时，在模型胶囊上标注琥珀色未配置状态点并在菜单内置顶配置入口。 */
  missingCredential?: boolean;
  disabled?: boolean;
}

interface PickerGroup {
  connectionId: string;
  label: string;
  model: string;
  catalog: GatewayModelCatalog | null;
}

function savedEntry(model: string): GatewayModelEntry {
  return {
    id: model,
    name: null,
    window: null,
    modalities: [],
    reasoningLevels: [],
    pricing: null,
    joinedFrom: null,
    capabilities: 'unknown',
  };
}

function groupRows(group: PickerGroup): GatewayModelEntry[] {
  const models = group.catalog?.models ?? [];
  if (!group.model || models.some((entry) => entry.id === group.model)) return models;
  return [...models, savedEntry(group.model)];
}

export function ModelPicker({
  model,
  connectionId = null,
  reasoningEffort,
  onSelectModel,
  onSelectConnectionModel,
  onSelectEffort,
  onOpenSettings,
  missingCredential = false,
  disabled = false,
}: ModelPickerProps) {
  const [catalog, setCatalog] = useState<GatewayModelCatalog | null>(null);
  const [groups, setGroups] = useState<PickerGroup[] | null>(null);
  const [settingsModel, setSettingsModel] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [menuSpace, setMenuSpace] = useState({ below: false, height: 0 });
  const [effortMenuOpen, setEffortMenuOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      if (onSelectConnectionModel && typeof getLlmSettingsDocument === 'function') {
        const document = await getLlmSettingsDocument();
        const enabled = document.connections.filter((connection) => connection.enabled);
        const loaded = await Promise.all(enabled.map(async (connection) => {
          let nextCatalog: GatewayModelCatalog | null = null;
          try {
            nextCatalog = await getLlmModels({ connectionId: connection.id });
          } catch {
            nextCatalog = { models: [], catalogStatus: 'offline' };
          }
          return {
            connectionId: connection.id,
            label: connection.label || connection.vendorId || connection.provider,
            model: connection.model,
            catalog: nextCatalog,
          };
        }));
        const fallback = enabled.find((connection) => connection.id === document.defaultConnectionId) ?? enabled[0];
        setGroups(loaded);
        setSettingsModel(fallback?.model ?? '');
        setCatalog(loaded.find((group) => group.connectionId === (connectionId || fallback?.id))?.catalog
          ?? { models: [], catalogStatus: 'offline' });
        return;
      }
      const [modelsResult, settingsResult] = await Promise.all([
        getLlmModels(),
        getLlmSettings(),
      ]);
      setGroups(null);
      setCatalog(modelsResult);
      setSettingsModel(settingsResult.model);
    } catch {
      // 桥不可达（浏览器预览等）：视同目录不可用，选择器退化为纯展示。
      setGroups(null);
      setCatalog({ models: [], catalogStatus: 'offline' });
    } finally {
      setLoading(false);
    }
  }, [connectionId, onSelectConnectionModel]);

  useEffect(() => {
    void refresh();
    const onSettingsChanged = () => {
      void refresh();
    };
    window.addEventListener(SETTINGS_CHANGED_EVENT, onSettingsChanged);
    return () => window.removeEventListener(SETTINGS_CHANGED_EVENT, onSettingsChanged);
  }, [refresh]);

  // 点击组件外部时收起两个弹层。
  useEffect(() => {
    if (!modelMenuOpen && !effortMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setModelMenuOpen(false);
        setEffortMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [modelMenuOpen, effortMenuOpen]);

  const effectiveModel = model ?? settingsModel;
  const selectedEntry: GatewayModelEntry | undefined = useMemo(
    () => catalog?.models.find((entry) => entry.id === effectiveModel),
    [catalog, effectiveModel],
  );
  const reasoningLevels = selectedEntry?.reasoningLevels ?? [];

  const status = catalog?.catalogStatus ?? 'offline';
  const statusBadge =
    status === 'offline' ? (
      <span className="inline-flex items-center gap-1 rounded-full border border-amber-400/50 bg-amber-400/10 px-1.5 py-0.5 text-[0.625rem] text-amber-700 dark:text-amber-300">
        {t('Catalog unavailable')}
      </span>
    ) : status === 'stale' ? (
      <span className="inline-flex items-center gap-1 rounded-full border border-agent-border bg-agent-muted px-1.5 py-0.5 text-[0.625rem] text-agent-muted-foreground">
        {t('Cached')}
      </span>
    ) : null;

  return (
    <div ref={rootRef} className="flex min-w-0 items-center gap-1">
      {/* flex + min-w-0 截断链：窄容器下模型 id 省略号收缩，而不是把
          旁边的圆形图标按钮压扁。 */}
      <div className="relative flex min-w-0">
        <button
          type="button"
          data-testid="model-picker"
          onClick={(event) => {
            const next = !modelMenuOpen;
            if (next) {
              const trigger = event.currentTarget;
              const rect = trigger.getBoundingClientRect();
              const panel = trigger.closest('.overflow-y-auto, .chat-panel-container')?.getBoundingClientRect();
              const above = rect.top - Math.max(0, panel?.top ?? 0);
              const below = Math.min(window.innerHeight, panel?.bottom ?? window.innerHeight) - rect.bottom;
              setMenuSpace({ below: below > above, height: Math.max(0, Math.max(above, below) - 8) });
            }
            setModelMenuOpen(next);
            setEffortMenuOpen(false);
            // 打开时若目录不可用/还没拉到，重试一次（网关可能刚恢复）。
            if (next && status !== 'live' && !loading) void refresh();
          }}
          disabled={disabled}
          className={[
            'inline-flex h-6 min-w-0 max-w-[160px] items-center gap-1 rounded-full border border-transparent bg-transparent px-2 text-[0.75rem] leading-[1.45] transition-colors hover:bg-agent-foreground/5 hover:text-agent-foreground disabled:cursor-not-allowed disabled:opacity-70 @sm:max-w-[220px]',
            model != null ? 'font-medium text-agent-foreground' : 'text-agent-muted-foreground',
          ].join(' ')}
          title={
            missingCredential
              ? t('API key not configured — click to set up ({model})', {
                  model: effectiveModel || t('Not configured'),
                })
              : status === 'offline'
                ? catalog?.error
                  ? t('Model catalog unavailable: {error} (you can still enter a model manually)', {
                      error: catalog.error,
                    })
                  : t('Model catalog unavailable (you can still enter a model manually)')
                : t('Current model: {model}', { model: effectiveModel || t('Not configured') })
          }
          aria-haspopup="menu"
          aria-expanded={modelMenuOpen}
        >
          {missingCredential && (
            <span
              data-testid="model-picker-missing-key"
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"
              aria-hidden="true"
            />
          )}
          <span className="min-w-0 truncate">{effectiveModel || t('Choose a model')}</span>
          {model != null && (
            <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded bg-agent-foreground/10 px-1 py-0.5 text-[0.5625rem] font-medium leading-none text-agent-foreground @max-[540px]:hidden">
              {t('This chat')}
            </span>
          )}
          <LuChevronDown className="h-3 w-3 shrink-0 text-agent-muted-foreground" />
        </button>

        {modelMenuOpen && (
          <div
            role="menu"
            className={`absolute right-0 z-50 w-80 max-w-[calc(100cqw-1rem)] overflow-y-auto rounded-agent-md border border-agent-border bg-agent-canvas p-1 shadow-lg ${menuSpace.below ? 'top-full mt-1' : 'bottom-full mb-1'}`}
            style={{ maxHeight: `min(18rem, ${menuSpace.height}px)` }}
          >
            {missingCredential && onOpenSettings && (
              <button
                type="button"
                role="menuitem"
                data-testid="model-picker-setup-key"
                onClick={() => {
                  setModelMenuOpen(false);
                  onOpenSettings('onboarding');
                }}
                className="sticky top-0 z-10 mb-1 flex w-full items-center gap-2 rounded border border-amber-500/30 bg-amber-50 px-2 py-1.5 text-left text-xs text-agent-foreground hover:bg-amber-100 dark:bg-amber-950 dark:hover:bg-amber-900"
              >
                <LuKeyRound className="h-3.5 w-3.5 shrink-0" />
                <span className="flex-1">{t('API key not configured')}</span>
                <span className="shrink-0 font-semibold text-amber-700 dark:text-amber-300">{t('Set up now →')}</span>
              </button>
            )}
            <div className="flex items-center justify-between gap-2 px-2 py-1">
              <span className="text-[0.625rem] font-semibold uppercase tracking-wider text-agent-muted-foreground">
                {t('Models (gateway catalog)')}
              </span>
              <span className="flex items-center gap-1">
                {statusBadge}
                <button
                  type="button"
                  onClick={() => void refresh()}
                  className="flex h-4 w-4 items-center justify-center rounded text-agent-muted-foreground transition-colors hover:text-agent-foreground"
                  title={t('Refresh catalog')}
                  aria-label={t('Refresh catalog')}
                >
                  <LuRefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
                </button>
                {onOpenSettings && (
                  <button
                    type="button"
                    onClick={() => {
                      onOpenSettings('manual');
                      setModelMenuOpen(false);
                      setEffortMenuOpen(false);
                    }}
                    className="flex h-4 w-4 items-center justify-center rounded text-agent-muted-foreground transition-colors hover:text-agent-foreground"
                    title={t('LLM settings')}
                    aria-label={t('LLM settings')}
                    data-testid="chat-llm-settings"
                  >
                    <LuSettings className="h-3 w-3" />
                  </button>
                )}
              </span>
            </div>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onSelectModel(null);
                onSelectConnectionModel?.(null);
                setModelMenuOpen(false);
              }}
              className={[
                'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[0.75rem] leading-[1.45] transition-colors',
                model == null
                  ? 'bg-agent-foreground/10 text-agent-foreground'
                  : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
              ].join(' ')}
            >
              <span className="min-w-0 flex-1 truncate">
                {settingsModel
                  ? t(groups ? 'Follow default ({model})' : 'Follow settings ({model})', { model: settingsModel })
                  : t(groups ? 'Follow default' : 'Follow settings')}
              </span>
            </button>
            {(groups ?? [{ connectionId: '', label: '', model: settingsModel, catalog }]).flatMap((group) => {
              const entries = groups ? groupRows(group) : (group.catalog?.models ?? []);
              const rows = entries.map((entry) => {
              const isActive = groups
                ? entry.id === model && group.connectionId === connectionId
                : entry.id === effectiveModel && model != null;
              const displayName =
                entry.name && entry.name !== entry.id ? entry.name : null;
              return (
                <button
                  key={groups ? `${group.connectionId}:${entry.id}` : entry.id}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onSelectModel(entry.id);
                    if (groups) onSelectConnectionModel?.({ connectionId: group.connectionId, model: entry.id });
                    // 换模型后旧档位未必支持：清掉让 sidecar 按新模型的
                    // 目录校验，而不是把旧档位硬发给新模型。
                    onSelectEffort(null);
                    setModelMenuOpen(false);
                  }}
                  className={[
                    'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[0.75rem] leading-[1.45] transition-colors',
                    isActive
                      ? 'bg-agent-foreground/10 text-agent-foreground'
                      : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
                  ].join(' ')}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{entry.id}</span>
                    {(displayName || entry.capabilities) && (
                      <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1">
                        {displayName ? (
                          <span className="truncate text-[0.625rem] text-agent-muted-foreground">
                            {displayName}
                          </span>
                        ) : null}
                        <ModelCapabilityChips entry={entry} />
                      </span>
                    )}
                  </span>
                </button>
              );
              });
              if (!groups) return rows;
              return [
                <div key={`${group.connectionId}:label`} className="px-2 pt-2 text-[0.625rem] font-medium text-agent-muted-foreground">
                  {group.label}
                  {group.catalog?.catalogStatus === 'offline' ? ` · ${t('Catalog unavailable')}` : ''}
                </div>,
                ...rows,
              ];
            })}
            {catalog != null && catalog.models.length === 0 && (
              <div className="px-2 py-2 text-[0.6875rem] text-agent-muted-foreground">
                {status === 'offline'
                  ? t('The catalog is empty. The gateway is unreachable, so messages still use the model in Settings.')
                  : t('The catalog is empty. The gateway reported no models.')}
              </div>
            )}
          </div>
        )}
      </div>

      {reasoningLevels.length > 0 && (
        <div className="relative shrink-0">
          <button
            type="button"
            onClick={() => {
              setEffortMenuOpen(!effortMenuOpen);
              setModelMenuOpen(false);
            }}
            disabled={disabled}
            className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-transparent bg-transparent px-1.5 text-[0.75rem] leading-[1.45] text-agent-muted-foreground transition-colors hover:bg-agent-foreground/5 hover:text-agent-foreground disabled:cursor-not-allowed disabled:opacity-70"
            title={t('Reasoning level (sent with every request; an error appears if the model does not support it)')}
            aria-haspopup="menu"
            aria-expanded={effortMenuOpen}
          >
            <span className="truncate">{reasoningEffort ?? t('Auto')}</span>
            <LuChevronDown className="h-3 w-3 shrink-0 text-agent-muted-foreground" />
          </button>
          {effortMenuOpen && (
            <div
              role="menu"
              className="absolute bottom-full right-0 z-50 mb-1 w-36 max-w-[calc(100cqw-1rem)] overflow-y-auto rounded-agent-md border border-agent-border bg-agent-canvas p-1 shadow-lg"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onSelectEffort(null);
                  setEffortMenuOpen(false);
                }}
                className={[
                  'flex w-full rounded px-2 py-1.5 text-left text-[0.75rem] leading-[1.45] transition-colors',
                  reasoningEffort == null
                    ? 'bg-agent-foreground/10 text-agent-foreground'
                    : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
                ].join(' ')}
              >
                {t('Auto')}
              </button>
              {reasoningLevels.map((level) => (
                <button
                  key={level}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onSelectEffort(level);
                    setEffortMenuOpen(false);
                  }}
                  className={[
                    'flex w-full rounded px-2 py-1.5 text-left text-[0.75rem] leading-[1.45] transition-colors',
                    reasoningEffort === level
                      ? 'bg-agent-foreground/10 text-agent-foreground'
                      : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
                  ].join(' ')}
                >
                  {level}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default ModelPicker;

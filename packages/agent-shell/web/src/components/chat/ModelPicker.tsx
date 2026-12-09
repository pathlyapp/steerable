import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  LuCheck,
  LuChevronDown,
  LuChevronRight,
  LuKeyRound,
  LuRefreshCw,
  LuSettings,
} from 'react-icons/lu';
import { ModelCapabilityChips } from '@/components/settings/ModelCapabilityChips';
import { formatContextWindow } from '@/components/settings/model-capabilities';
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
 * Fallback thinking-effort levels offered for uncatalogued models
 * (`capabilities === 'unknown'`, e.g. newly released or custom gateway models).
 */
const UNCATALOGUED_REASONING_LEVELS = ['low', 'medium', 'high', 'max'] as const;

const MODALITY_LABELS: Record<string, string> = {
  text: 'Text',
  image: 'Image',
  pdf: 'PDF',
  audio: 'Audio',
  video: 'Video',
};

const MENU_WIDTH = 320;
const DETAIL_CARD_WIDTH = 256;
const POPOVER_GAP = 6;
const VIEWPORT_MARGIN = 8;

/**
 * ModelPicker — 聊天输入框的模型与思考强度选择器。
 *
 * 数据源是网关活目录（`GET /api/v2/llm/models` → sidecar `models.list`）：
 * 网关真正接受的 id，经 models.dev 能力表 join 出 reasoning 档位。目录
 * 只做发现、不做路由白名单——设置里的模型即使不在目录里也照常显示、
 * 照常可发。悬停或聚焦任意模型行时，在侧边详情卡中展示模型元数据与
 * 「思考强度」设置（对已收录模型展示精确支持档位，对未收录的自定义/
 * 新模型开放通用档位并透传给网关校验）。
 *
 * 目录状态按载荷如实披露：live 不标；stale 标「缓存」；offline 标
 * 「目录不可用」（此时选择器仍可用，只是没有目录行）。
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

interface InspectedTarget {
  connectionId: string;
  entry: GatewayModelEntry;
}

interface MenuLayout {
  left: number;
  width: number;
  maxHeight: number;
  below: boolean;
  top?: number;
  bottom?: number;
  detailSide: 'right' | 'left' | 'inline';
  detailLeft?: number;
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

function effortOptionsForEntry(entry: GatewayModelEntry | null | undefined): {
  levels: readonly string[];
  unverified: boolean;
} {
  if (!entry) return { levels: UNCATALOGUED_REASONING_LEVELS, unverified: true };
  if (entry.reasoningLevels.length > 0) {
    return { levels: entry.reasoningLevels, unverified: false };
  }
  if (entry.capabilities === 'known') {
    return { levels: [], unverified: false };
  }
  return { levels: UNCATALOGUED_REASONING_LEVELS, unverified: true };
}

function formatEffortLabel(level: string | null | undefined): string {
  return level ? t(level) : t('Auto');
}

function formatPriceAmount(amount: number): string {
  const rounded = Number(amount.toFixed(2));
  return `$${rounded}`;
}

function formatPricingSummary(pricing: GatewayModelEntry['pricing']): string | null {
  if (!pricing) return null;
  const { promptPerMtok, completionPerMtok } = pricing;
  if (promptPerMtok == null && completionPerMtok == null) return null;
  if (promptPerMtok != null && completionPerMtok != null) {
    return `${formatPriceAmount(promptPerMtok)} / ${formatPriceAmount(completionPerMtok)} / M`;
  }
  const only = promptPerMtok ?? completionPerMtok;
  return only != null ? `${formatPriceAmount(only)} / M` : null;
}

function formatModalitiesSummary(modalities: readonly string[]): string | null {
  if (!modalities.length) return null;
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const mod of modalities) {
    const key = mod.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push(MODALITY_LABELS[key] ? t(MODALITY_LABELS[key]) : mod);
  }
  return labels.join(' · ');
}

function computeMenuLayout(trigger: HTMLElement): MenuLayout {
  const rect = trigger.getBoundingClientRect();
  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  const width = Math.min(MENU_WIDTH, Math.max(220, vw - VIEWPORT_MARGIN * 2));
  const rawLeft = rect.right > 0 ? rect.right - width : VIEWPORT_MARGIN;
  const left = Math.max(VIEWPORT_MARGIN, Math.min(rawLeft, vw - width - VIEWPORT_MARGIN));
  const above = Math.max(0, rect.top - VIEWPORT_MARGIN);
  const belowSpace = Math.max(0, vh - rect.bottom - VIEWPORT_MARGIN);
  const below = belowSpace > above;
  const availableVertical = below ? belowSpace : above;
  const maxHeight = Math.max(180, Math.min(352, availableVertical - POPOVER_GAP));

  const spaceRight = vw - (left + width) - VIEWPORT_MARGIN;
  const spaceLeft = left - VIEWPORT_MARGIN;
  let detailSide: 'right' | 'left' | 'inline' = 'inline';
  let detailLeft: number | undefined;
  if (spaceRight >= DETAIL_CARD_WIDTH + POPOVER_GAP) {
    detailSide = 'right';
    detailLeft = left + width + POPOVER_GAP;
  } else if (spaceLeft >= DETAIL_CARD_WIDTH + POPOVER_GAP) {
    detailSide = 'left';
    detailLeft = left - DETAIL_CARD_WIDTH - POPOVER_GAP;
  }

  return {
    left,
    width,
    maxHeight,
    below,
    ...(below
      ? { top: Math.min(vh - VIEWPORT_MARGIN - 120, rect.bottom + POPOVER_GAP) }
      : { bottom: Math.max(VIEWPORT_MARGIN, vh - rect.top + POPOVER_GAP) }),
    detailSide,
    detailLeft,
  };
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
  const [defaultConnectionId, setDefaultConnectionId] = useState<string>('');
  const [settingsModel, setSettingsModel] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [menuLayout, setMenuLayout] = useState<MenuLayout | null>(null);
  const [inspected, setInspected] = useState<InspectedTarget | null>(null);
  const [effortListExpanded, setEffortListExpanded] = useState(false);
  const [effortMenuOpen, setEffortMenuOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const portalRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      if (onSelectConnectionModel && typeof getLlmSettingsDocument === 'function') {
        const document = await getLlmSettingsDocument();
        const enabled = document.connections.filter((connection) => connection.enabled);
        const loaded = await Promise.all(
          enabled.map(async (connection) => {
            let nextCatalog: GatewayModelCatalog | null = null;
            try {
              nextCatalog = await getLlmModels({ connectionId: connection.id, capability: 'chat' });
            } catch {
              nextCatalog = { models: [], catalogStatus: 'offline' };
            }
            return {
              connectionId: connection.id,
              label: connection.label || connection.vendorId || connection.provider,
              model: connection.model,
              catalog: nextCatalog,
            };
          }),
        );
        const fallback =
          enabled.find((connection) => connection.id === document.defaultConnectionId) ?? enabled[0];
        setGroups(loaded);
        setDefaultConnectionId(fallback?.id ?? '');
        setSettingsModel(fallback?.model ?? '');
        setCatalog(
          loaded.find((group) => group.connectionId === (connectionId || fallback?.id))?.catalog ??
            { models: [], catalogStatus: 'offline' },
        );
        return;
      }
      const [modelsResult, settingsResult] = await Promise.all([
        getLlmModels({ capability: 'chat' }),
        getLlmSettings(),
      ]);
      setGroups(null);
      setDefaultConnectionId('');
      setCatalog(modelsResult);
      setSettingsModel(settingsResult.model);
    } catch {
      // 桥不可达（浏览器预览等）：视同目录不可用，选择器退化为纯展示。
      setGroups(null);
      setDefaultConnectionId('');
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

  const effectiveConnectionId = connectionId ?? defaultConnectionId;
  const effectiveModel = model ?? settingsModel;

  const selectedEntry: GatewayModelEntry | undefined = useMemo(() => {
    if (groups) {
      const activeGroup = groups.find((group) => group.connectionId === effectiveConnectionId);
      const fromActive = activeGroup?.catalog?.models.find((entry) => entry.id === effectiveModel);
      if (fromActive) return fromActive;
    }
    return catalog?.models.find((entry) => entry.id === effectiveModel);
  }, [catalog, effectiveConnectionId, effectiveModel, groups]);

  const activeEffortOptions = useMemo(
    () => effortOptionsForEntry(selectedEntry ?? (effectiveModel ? savedEntry(effectiveModel) : null)),
    [effectiveModel, selectedEntry],
  );
  const showQuickEffortButton =
    (selectedEntry?.reasoningLevels.length ?? 0) > 0 || reasoningEffort != null;

  const resolveActiveTarget = useCallback((): InspectedTarget | null => {
    if (groups) {
      const activeGroup =
        groups.find((group) => group.connectionId === effectiveConnectionId) ?? groups[0];
      if (activeGroup) {
        const rows = groupRows(activeGroup);
        const found = rows.find((entry) => entry.id === effectiveModel);
        if (found) return { connectionId: activeGroup.connectionId, entry: found };
        if (effectiveModel) {
          return { connectionId: activeGroup.connectionId, entry: savedEntry(effectiveModel) };
        }
        if (rows[0]) return { connectionId: activeGroup.connectionId, entry: rows[0] };
      }
      return null;
    }
    const found = catalog?.models.find((entry) => entry.id === effectiveModel);
    if (found) return { connectionId: '', entry: found };
    if (effectiveModel) return { connectionId: '', entry: savedEntry(effectiveModel) };
    const first = catalog?.models[0];
    return first ? { connectionId: '', entry: first } : null;
  }, [catalog, effectiveConnectionId, effectiveModel, groups]);

  // Keep inspected target populated if catalog finishes loading while menu is open.
  useEffect(() => {
    if (!modelMenuOpen) return;
    if (!inspected) {
      const initial = resolveActiveTarget();
      if (initial) setInspected(initial);
    }
  }, [inspected, modelMenuOpen, resolveActiveTarget]);

  // 点击外部或按 Esc 时收起弹层。
  useEffect(() => {
    if (!modelMenuOpen && !effortMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      const inRoot = rootRef.current?.contains(target) ?? false;
      const inPortal = portalRef.current?.contains(target) ?? false;
      if (!inRoot && !inPortal) {
        setModelMenuOpen(false);
        setEffortMenuOpen(false);
        setEffortListExpanded(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setModelMenuOpen(false);
        setEffortMenuOpen(false);
        setEffortListExpanded(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [modelMenuOpen, effortMenuOpen]);

  // Reposition portal on window resize while open.
  useEffect(() => {
    if (!modelMenuOpen) return;
    const onResize = () => {
      if (triggerRef.current) setMenuLayout(computeMenuLayout(triggerRef.current));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [modelMenuOpen]);

  const isTargetActive = useCallback(
    (target: InspectedTarget) => {
      if (groups) {
        return (
          target.entry.id === effectiveModel &&
          target.connectionId === effectiveConnectionId
        );
      }
      return target.entry.id === effectiveModel;
    },
    [effectiveConnectionId, effectiveModel, groups],
  );

  const handleSelectEffortForTarget = useCallback(
    (target: InspectedTarget, nextEffort: string | null) => {
      if (!isTargetActive(target)) {
        onSelectModel(target.entry.id);
        if (groups) {
          onSelectConnectionModel?.({
            connectionId: target.connectionId,
            model: target.entry.id,
          });
        }
      }
      onSelectEffort(nextEffort);
      setEffortListExpanded(false);
      setModelMenuOpen(false);
    },
    [groups, isTargetActive, onSelectConnectionModel, onSelectEffort, onSelectModel],
  );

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

  const inspectedTarget = inspected ?? resolveActiveTarget();
  const inspectedEffortOptions = inspectedTarget
    ? effortOptionsForEntry(inspectedTarget.entry)
    : null;

  const renderDetailCardContent = (target: InspectedTarget, compact: boolean) => {
    const { entry } = target;
    const options = effortOptionsForEntry(entry);
    const active = isTargetActive(target);
    const currentEffort = active ? reasoningEffort : null;
    const windowLabel = formatContextWindow(entry.window);
    const pricingLabel = formatPricingSummary(entry.pricing);
    const modalitiesLabel = formatModalitiesSummary(entry.modalities);
    const hasDistinctName = Boolean(entry.name && entry.name !== entry.id);

    return (
      <div
        data-testid="model-detail-card"
        className={
          compact
            ? 'mt-1 border-t border-agent-border/70 px-2 pb-1.5 pt-2'
            : 'rounded-xl border border-agent-border bg-agent-canvas p-3.5 shadow-xl'
        }
      >
        <div className="min-w-0">
          <div className="truncate text-[0.8125rem] font-semibold leading-snug text-agent-foreground">
            {entry.name || entry.id}
          </div>
          {hasDistinctName && (
            <div className="mt-0.5 break-all font-mono text-[0.6875rem] leading-tight text-agent-muted-foreground">
              {entry.id}
            </div>
          )}
          {entry.capabilities === 'unknown' ? (
            <p className="mt-1.5 text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
              {t('Uncatalogued model; actual support depends on the gateway')}
            </p>
          ) : modalitiesLabel ? (
            <p className="mt-1.5 text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
              {modalitiesLabel}
            </p>
          ) : null}
        </div>

        <div className="my-2.5 border-t border-agent-border/60" />

        <div className="space-y-1 text-[0.75rem]">
          {/* 思考强度 row — WorkBuddy style */}
          <div>
            {options.levels.length > 0 ? (
              <button
                type="button"
                data-testid="model-detail-effort-trigger"
                onClick={() => setEffortListExpanded((prev) => !prev)}
                aria-expanded={effortListExpanded}
                className="flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-agent-foreground/5"
              >
                <span className="text-agent-muted-foreground">{t('Thinking effort')}</span>
                <span className="inline-flex items-center gap-1 font-medium text-agent-foreground">
                  <span>{formatEffortLabel(currentEffort)}</span>
                  {effortListExpanded ? (
                    <LuChevronDown className="h-3.5 w-3.5 text-agent-muted-foreground" />
                  ) : (
                    <LuChevronRight className="h-3.5 w-3.5 text-agent-muted-foreground" />
                  )}
                </span>
              </button>
            ) : (
              <div className="flex items-center justify-between gap-2 px-1.5 py-1.5">
                <span className="text-agent-muted-foreground">{t('Thinking effort')}</span>
                <span className="text-agent-muted-foreground/80">{t('Not supported')}</span>
              </div>
            )}

            {options.levels.length > 0 && effortListExpanded && (
              <div
                role="listbox"
                aria-label={t('Thinking effort')}
                className="mt-1 space-y-0.5 rounded-lg border border-agent-border/70 bg-agent-muted/40 p-1"
              >
                <button
                  type="button"
                  role="option"
                  aria-selected={currentEffort == null}
                  data-testid="model-detail-effort-auto"
                  onClick={() => handleSelectEffortForTarget(target, null)}
                  className={[
                    'flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-[0.75rem] transition-colors',
                    currentEffort == null
                      ? 'bg-agent-foreground/10 font-medium text-agent-foreground'
                      : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
                  ].join(' ')}
                >
                  <span>{t('Auto')}</span>
                  {currentEffort == null && (
                    <LuCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  )}
                </button>
                {options.levels.map((level) => {
                  const selected = currentEffort === level;
                  return (
                    <button
                      key={level}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-testid={`model-detail-effort-${level}`}
                      onClick={() => handleSelectEffortForTarget(target, level)}
                      className={[
                        'flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-[0.75rem] transition-colors',
                        selected
                          ? 'bg-agent-foreground/10 font-medium text-agent-foreground'
                          : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
                      ].join(' ')}
                    >
                      <span>{t(level)}</span>
                      {selected && (
                        <LuCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {windowLabel && (
            <div className="flex items-center justify-between gap-2 px-1.5 py-1.5">
              <span className="text-agent-muted-foreground">{t('Context window')}</span>
              <span className="font-medium text-agent-foreground">{windowLabel}</span>
            </div>
          )}

          {pricingLabel && (
            <div
              className="flex items-center justify-between gap-2 px-1.5 py-1.5"
              title={t('Per million tokens (input / output)')}
            >
              <span className="text-agent-muted-foreground">{t('Pricing')}</span>
              <span className="font-medium tabular-nums text-agent-foreground">
                {pricingLabel}
              </span>
            </div>
          )}

          {!compact && modalitiesLabel && entry.capabilities === 'unknown' && (
            <div className="flex items-center justify-between gap-2 px-1.5 py-1.5">
              <span className="text-agent-muted-foreground">{t('Input')}</span>
              <span className="text-right text-agent-foreground">{modalitiesLabel}</span>
            </div>
          )}
        </div>
      </div>
    );
  };

  const menuPortal =
    modelMenuOpen && menuLayout && typeof document !== 'undefined'
      ? createPortal(
          <div ref={portalRef} className="select-none">
            {/* 主模型列表弹层 */}
            <div
              className="fixed z-[60] flex flex-col overflow-hidden rounded-xl border border-agent-border bg-agent-canvas shadow-xl"
              style={{
                left: `${menuLayout.left}px`,
                width: `${menuLayout.width}px`,
                ...(menuLayout.below
                  ? { top: `${menuLayout.top}px` }
                  : { bottom: `${menuLayout.bottom}px` }),
              }}
            >
              <div
                role="menu"
                className="overflow-y-auto p-1"
                style={{ maxHeight: `${menuLayout.maxHeight}px` }}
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
                    <span className="shrink-0 font-semibold text-amber-700 dark:text-amber-300">
                      {t('Set up now →')}
                    </span>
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
                  onMouseEnter={() => {
                    const fallbackTarget = resolveActiveTarget();
                    if (fallbackTarget) {
                      setInspected(fallbackTarget);
                      setEffortListExpanded(false);
                    }
                  }}
                  onClick={() => {
                    onSelectModel(null);
                    onSelectConnectionModel?.(null);
                    setModelMenuOpen(false);
                  }}
                  className={[
                    'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[0.75rem] leading-[1.45] transition-colors',
                    model == null
                      ? 'bg-agent-foreground/10 text-agent-foreground'
                      : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
                  ].join(' ')}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {settingsModel
                      ? t(groups ? 'Follow default ({model})' : 'Follow settings ({model})', {
                          model: settingsModel,
                        })
                      : t(groups ? 'Follow default' : 'Follow settings')}
                  </span>
                  {model == null && (
                    <LuCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  )}
                </button>

                {(groups ?? [{ connectionId: '', label: '', model: settingsModel, catalog }]).flatMap(
                  (group) => {
                    const entries = groups ? groupRows(group) : (group.catalog?.models ?? []);
                    const rows = entries.map((entry) => {
                      const rowTarget: InspectedTarget = {
                        connectionId: group.connectionId,
                        entry,
                      };
                      const isExplicitActive = groups
                        ? entry.id === model && group.connectionId === connectionId
                        : entry.id === effectiveModel && model != null;
                      const isRowActive = isTargetActive(rowTarget);
                      const isRowInspected =
                        inspectedTarget?.entry.id === entry.id &&
                        inspectedTarget?.connectionId === group.connectionId;
                      const displayName =
                        entry.name && entry.name !== entry.id ? entry.name : null;

                      return (
                        <button
                          key={groups ? `${group.connectionId}:${entry.id}` : entry.id}
                          type="button"
                          role="menuitem"
                          onMouseEnter={() => {
                            if (
                              inspectedTarget?.entry.id !== entry.id ||
                              inspectedTarget?.connectionId !== group.connectionId
                            ) {
                              setInspected(rowTarget);
                              setEffortListExpanded(false);
                            }
                          }}
                          onFocus={() => {
                            if (
                              inspectedTarget?.entry.id !== entry.id ||
                              inspectedTarget?.connectionId !== group.connectionId
                            ) {
                              setInspected(rowTarget);
                              setEffortListExpanded(false);
                            }
                          }}
                          onClick={() => {
                            if (!isRowActive) {
                              onSelectModel(entry.id);
                              if (groups) {
                                onSelectConnectionModel?.({
                                  connectionId: group.connectionId,
                                  model: entry.id,
                                });
                              }
                              // 换模型后旧档位未必支持：清掉让 sidecar 按新模型的
                              // 目录校验，而不是把旧档位硬发给新模型。
                              onSelectEffort(null);
                            }
                            setModelMenuOpen(false);
                          }}
                          className={[
                            'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[0.75rem] leading-[1.45] transition-colors',
                            isExplicitActive || isRowActive
                              ? 'bg-agent-foreground/10 text-agent-foreground'
                              : isRowInspected
                                ? 'bg-agent-foreground/6 text-agent-foreground'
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
                          {isRowActive && (
                            <span className="inline-flex shrink-0 items-center gap-1">
                              {reasoningEffort && (
                                <span className="rounded bg-agent-foreground/10 px-1 py-0.5 text-[0.625rem] font-medium leading-none text-agent-foreground">
                                  {formatEffortLabel(reasoningEffort)}
                                </span>
                              )}
                              <LuCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                            </span>
                          )}
                        </button>
                      );
                    });
                    if (!groups) return rows;
                    return [
                      <div
                        key={`${group.connectionId}:label`}
                        className="px-2 pt-2 text-[0.625rem] font-medium text-agent-muted-foreground"
                      >
                        {group.label}
                        {group.catalog?.catalogStatus === 'offline'
                          ? ` · ${t('Catalog unavailable')}`
                          : ''}
                      </div>,
                      ...rows,
                    ];
                  },
                )}

                {catalog != null && catalog.models.length === 0 && (
                  <div className="px-2 py-2 text-[0.6875rem] text-agent-muted-foreground">
                    {status === 'offline'
                      ? t(
                          'The catalog is empty. The gateway is unreachable, so messages still use the model in Settings.',
                        )
                      : t('The catalog is empty. The gateway reported no models.')}
                  </div>
                )}
              </div>

              {/* 窄视口回退：无左右空间放浮动侧卡时，在菜单底部内联展示详情与思考强度 */}
              {menuLayout.detailSide === 'inline' &&
                inspectedTarget &&
                renderDetailCardContent(inspectedTarget, true)}

              {onOpenSettings && (
                <div className="border-t border-agent-border/70 p-1">
                  <button
                    type="button"
                    data-testid="model-picker-configure-models"
                    onClick={() => {
                      onOpenSettings('manual');
                      setModelMenuOpen(false);
                      setEffortMenuOpen(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[0.75rem] text-agent-muted-foreground transition-colors hover:bg-agent-foreground/5 hover:text-agent-foreground"
                  >
                    <LuSettings className="h-3.5 w-3.5 shrink-0" />
                    <span>{t('Configure custom models')}</span>
                  </button>
                </div>
              )}
            </div>

            {/* WorkBuddy 风格侧边详情浮卡（展示模型信息 + 思考强度设置） */}
            {menuLayout.detailSide !== 'inline' &&
              menuLayout.detailLeft != null &&
              inspectedTarget &&
              inspectedEffortOptions && (
                <div
                  className="fixed z-[60]"
                  style={{
                    left: `${menuLayout.detailLeft}px`,
                    width: `${DETAIL_CARD_WIDTH}px`,
                    ...(menuLayout.below
                      ? { top: `${menuLayout.top}px` }
                      : { bottom: `${menuLayout.bottom}px` }),
                  }}
                >
                  {renderDetailCardContent(inspectedTarget, false)}
                </div>
              )}
          </div>,
          document.body,
        )
      : null;

  return (
    <div ref={rootRef} className="flex min-w-0 items-center gap-1">
      {/* flex + min-w-0 截断链：窄容器下模型 id 省略号收缩，而不是把
          旁边的圆形图标按钮压扁。 */}
      <div className="relative flex min-w-0">
        <button
          ref={triggerRef}
          type="button"
          data-testid="model-picker"
          onClick={(event) => {
            const next = !modelMenuOpen;
            if (next) {
              setMenuLayout(computeMenuLayout(event.currentTarget));
              setInspected(resolveActiveTarget());
              setEffortListExpanded(false);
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
                : reasoningEffort
                  ? `${t('Current model: {model}', { model: effectiveModel || t('Not configured') })} · ${t('Thinking effort')}: ${formatEffortLabel(reasoningEffort)}`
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

        {menuPortal}
      </div>

      {showQuickEffortButton && activeEffortOptions.levels.length > 0 && (
        <div className="relative shrink-0">
          <button
            type="button"
            data-testid="reasoning-effort-picker"
            onClick={() => {
              setEffortMenuOpen(!effortMenuOpen);
              setModelMenuOpen(false);
            }}
            disabled={disabled}
            className={[
              'inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-transparent bg-transparent px-1.5 text-[0.75rem] leading-[1.45] transition-colors hover:bg-agent-foreground/5 hover:text-agent-foreground disabled:cursor-not-allowed disabled:opacity-70',
              reasoningEffort != null
                ? 'font-medium text-agent-foreground'
                : 'text-agent-muted-foreground',
            ].join(' ')}
            title={t(
              'Reasoning level (sent with every request; an error appears if the model does not support it)',
            )}
            aria-haspopup="menu"
            aria-expanded={effortMenuOpen}
          >
            <span className="truncate">{formatEffortLabel(reasoningEffort)}</span>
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
                  'flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-[0.75rem] leading-[1.45] transition-colors',
                  reasoningEffort == null
                    ? 'bg-agent-foreground/10 text-agent-foreground'
                    : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
                ].join(' ')}
              >
                <span>{t('Auto')}</span>
                {reasoningEffort == null && (
                  <LuCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                )}
              </button>
              {activeEffortOptions.levels.map((level) => (
                <button
                  key={level}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onSelectEffort(level);
                    setEffortMenuOpen(false);
                  }}
                  className={[
                    'flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-[0.75rem] leading-[1.45] transition-colors',
                    reasoningEffort === level
                      ? 'bg-agent-foreground/10 text-agent-foreground'
                      : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
                  ].join(' ')}
                >
                  <span>{t(level)}</span>
                  {reasoningEffort === level && (
                    <LuCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  )}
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

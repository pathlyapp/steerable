import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import {
  LuLoaderCircle,
  LuRefreshCw,
} from 'react-icons/lu';
import {
  getCompatFlags,
  getProviderPresets,
  getLlmModels,
  refreshModelCatalog,
  resolveProviderPreset,
  type CompatFlagDescriptor,
  type GatewayModelEntry,
  type LlmConnection,
  type ProviderPresetDescriptor,
  type ProviderPresetOverride,
} from '@/lib/local-api';
import {
  defaultModelForVendor,
  inferVendorId,
  llmProviderFromWireKind,
  modelPickerRows,
  usesOpenAiCompatExtras,
  type LiveCatalogStatus,
  type VendorOption,
} from '@/components/settings/llm-vendors';
import { ModelCapabilityChips } from '@/components/settings/ModelCapabilityChips';
import { modelCapabilityChips } from '@/components/settings/model-capabilities';
import { ModelIdCombobox } from '@/components/settings/ModelIdCombobox';
import { SettingsSaveButton } from '@/components/settings/SettingsSaveButton';
import { SettingDisclosure } from '@/components/settings/primitives';
import { t } from '@/i18n';
import type { LlmSettingsPanelHandle } from './LlmSettingsPanel';
import {
  COMPAT_AUTO,
  formStateFromOverrides,
  overridesFromFormState,
  type CompatFormState,
} from '@/components/settings/compat-flags-model';
import {
  choiceFromPresetMode,
  descriptorLabel,
  overrideFromDescriptor,
  overridesEqual,
  presetModeFromChoice,
  summarizePreset,
  type PresetMode,
} from '@/components/settings/preset-choice-model';

interface DetailProps {
  connection: LlmConnection;
  vendors: VendorOption[];
  systemPrompt?: string;
  execTimeoutSeconds?: number;
  onSave: (
    draft: LlmConnection,
    globals: { systemPrompt?: string; execTimeoutSeconds?: number },
  ) => Promise<void>;
  onReadyChange: (ready: boolean) => void;
  saving: boolean;
  showFooterSave: boolean;
  collapseAdvanced: boolean;
  focusKey: boolean;
  lockChatEnabled?: boolean;
}

function origin(url?: string) {
  try { return new URL(url ?? '').origin; } catch { return undefined; }
}

export const LlmConnectionDetail = forwardRef<LlmSettingsPanelHandle, DetailProps>(
  function LlmConnectionDetail(
    { connection, vendors, systemPrompt, execTimeoutSeconds, onSave, onReadyChange, saving, showFooterSave, collapseAdvanced, focusKey, lockChatEnabled },
    ref,
  ) {
  const [settings, setSettings] = useState<LlmConnection>(() => ({
    ...connection, vendorId: connection.vendorId || inferVendorId(connection, vendors),
  }));
  const [cleared, setCleared] = useState(false);
  const [liveEntries, setLiveEntries] = useState<GatewayModelEntry[]>([]);
  const [liveCatalogStatus, setLiveCatalogStatus] = useState<LiveCatalogStatus>('idle');
  const [modelsRefreshing, setModelsRefreshing] = useState(false);
  const [catalogSyncing, setCatalogSyncing] = useState(false);
  const [catalogSyncNote, setCatalogSyncNote] = useState<string | null>(null);
  const [keyTest, setKeyTest] = useState<
    | { status: 'idle' }
    | { status: 'testing' }
    | { status: 'ok'; count: number }
    | { status: 'fail'; detail: string }
  >({ status: 'idle' });
  const [loading, setLoading] = useState(true);
  const [timeoutText, setTimeoutText] = useState(
    execTimeoutSeconds && execTimeoutSeconds > 0 ? String(execTimeoutSeconds) : '',
  );

  // W1.3.2 compat 旗标：词汇表由 sidecar compat.describe 服务化（框架是
  // 单一真源）；表单三态字符串，'auto' = 不覆盖、走框架 URL 自动探测。
  const [compatFlags, setCompatFlags] = useState<CompatFlagDescriptor[]>([]);
  const [compatForm, setCompatForm] = useState<CompatFormState>({});

  // 厂商参数预制：注册表由 sidecar presets.describe 服务化；resolvedPreset
  // 是「自动」档下当前 baseUrl+model 的命中预览（presets.resolve）。
  const [presetMode, setPresetMode] = useState<PresetMode>('auto');
  const [presetList, setPresetList] = useState<ProviderPresetDescriptor[]>([]);
  const [presetPinnedIdx, setPresetPinnedIdx] = useState(-1);
  const [resolvedPreset, setResolvedPreset] = useState<ProviderPresetOverride | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([
      getCompatFlags().then((result) => result.flags).catch(() => []),
      getProviderPresets().then((result) => result.presets).catch(() => []),
    ]).then(([flags, presets]) => {
      if (!active) return;
      setCompatFlags(flags);
      setCompatForm(formStateFromOverrides(connection.compat, flags));
      setPresetList(presets);
      setPresetMode(presetModeFromChoice(connection.presets));
      const override = connection.presets?.override;
      setPresetPinnedIdx(override ? presets.findIndex((d) =>
        overridesEqual(overrideFromDescriptor(d), override)) : -1);
      setLoading(false);
    });
    return () => { active = false; };
  }, [connection]);

  // 「自动」档的命中预览：baseUrl/model 变化后向框架求一次 resolve
  // （防抖 300ms；sidecar 未就绪时静默留空，预览区显示提示）。
  useEffect(() => {
    if (!usesOpenAiCompatExtras(settings.provider) || presetMode !== 'auto') return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      resolveProviderPreset(settings.baseUrl || undefined, settings.model || undefined)
        .then(({ preset }) => {
          if (!cancelled) setResolvedPreset(preset);
        })
        .catch(() => {
          if (!cancelled) setResolvedPreset(null);
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [settings.provider, settings.baseUrl, settings.model, presetMode]);

  const selectedVendor =
    vendors.find((v) => v.id === (settings.vendorId || inferVendorId(settings, vendors))) ??
    vendors.find((v) => v.id === 'custom') ??
    vendors[0];

  const catalogModels = selectedVendor?.models ?? [];
  const modelOptions = modelPickerRows(
    liveEntries,
    catalogModels,
    settings.model,
    liveCatalogStatus,
  );
  const selectedEntry = liveEntries.find((entry) => entry.id === settings.model) ?? null;
  const selectedKnownEmpty =
    selectedEntry?.capabilities === 'known' &&
    modelCapabilityChips(selectedEntry, { detail: true }).length === 0;

  const featuredVendors = vendors.filter((v) => v.featured);
  const otherVendors = vendors.filter((v) => !v.featured);

  useEffect(() => {
    const baseUrl = settings.baseUrl?.trim();
    if (!baseUrl) {
      setLiveEntries([]);
      setLiveCatalogStatus('idle');
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      getLlmModels({
        baseUrl,
        apiKey: settings.apiKey || undefined,
        provider: settings.provider,
      })
        .then((catalog) => {
          if (cancelled) return;
          setLiveEntries(catalog.models);
          setLiveCatalogStatus(catalog.catalogStatus);
        })
        .catch(() => {
          if (cancelled) return;
          setLiveEntries([]);
          setLiveCatalogStatus('offline');
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [settings.baseUrl, settings.apiKey, settings.provider]);

  useEffect(() => {
    setKeyTest({ status: 'idle' });
  }, [settings.baseUrl, settings.apiKey, settings.provider]);

  useEffect(() => {
    setCatalogSyncNote(null);
  }, [settings.model, settings.baseUrl]);

  const handleSwitchVendor = (vendorId: string) => {
    const vendor = vendors.find((v) => v.id === vendorId);
    if (!vendor) return;
    setLiveEntries([]);
    setLiveCatalogStatus('idle');
    setCleared(true);
    setSettings((prev) => ({
      ...prev,
      apiKey: '',
      vendorId: vendor.id,
      provider: llmProviderFromWireKind(vendor.wireKind),
      baseUrl: vendor.apiBaseUrl ?? '',
      model: defaultModelForVendor(vendor),
    }));
  };

  const handleRefreshModels = async () => {
    const baseUrl = settings.baseUrl?.trim();
    if (!baseUrl || modelsRefreshing) return;
    setModelsRefreshing(true);
    try {
      const catalog = await getLlmModels({
        baseUrl,
        apiKey: settings.apiKey || undefined,
        provider: settings.provider,
        refresh: true,
      });
      setLiveEntries(catalog.models);
      setLiveCatalogStatus(catalog.catalogStatus);
    } catch {
      setLiveEntries([]);
      setLiveCatalogStatus('offline');
    } finally {
      setModelsRefreshing(false);
    }
  };

  const handleSyncCatalogInline = async () => {
    const baseUrl = settings.baseUrl?.trim();
    if (catalogSyncing) return;
    setCatalogSyncing(true);
    setCatalogSyncNote(null);
    try {
      const { result } = await refreshModelCatalog();
      if (result.outcome === 'failed') {
        setCatalogSyncNote(t('Catalog update failed. Continuing with the current catalog.'));
        return;
      }
      if (baseUrl) {
        const catalog = await getLlmModels({
          baseUrl,
          apiKey: settings.apiKey || undefined,
          provider: settings.provider,
          refresh: true,
        });
        setLiveEntries(catalog.models);
        setLiveCatalogStatus(catalog.catalogStatus);
        const refreshed = catalog.models.find((m) => m.id === settings.model.trim());
        if (!refreshed || refreshed.capabilities === 'unknown') {
          setCatalogSyncNote(
            t('Catalog is up to date; this id is not listed (custom aliases still work).'),
          );
        }
      }
    } catch {
      setCatalogSyncNote(t('Catalog update failed. Continuing with the current catalog.'));
    } finally {
      setCatalogSyncing(false);
    }
  };

  const handleTestKey = async () => {
    const baseUrl = settings.baseUrl?.trim();
    if (!baseUrl || keyTest.status === 'testing') return;
    setKeyTest({ status: 'testing' });
    try {
      const catalog = await getLlmModels({
        baseUrl,
        apiKey: settings.apiKey || undefined,
        provider: settings.provider,
        refresh: true,
      });
      setLiveEntries(catalog.models);
      setLiveCatalogStatus(catalog.catalogStatus);
      if (catalog.catalogStatus === 'offline') {
        setKeyTest({
          status: 'fail',
          detail: catalog.error || t('Gateway catalog unavailable'),
        });
        return;
      }
      setKeyTest({ status: 'ok', count: catalog.models.length });
    } catch (err) {
      setLiveEntries([]);
      setLiveCatalogStatus('offline');
      setKeyTest({
        status: 'fail',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleSave = async () => {
    if (saving || loading || !settings.model.trim()) return;
    await onSave({
        ...settings,
        label: settings.label?.trim() || undefined,
        provider: settings.provider,
        vendorId: settings.vendorId,
        model: settings.model.trim(),
        baseUrl: settings.baseUrl?.trim() || undefined,
        apiKey: settings.apiKey?.trim() || undefined,
        temperature: settings.temperature,
        maxTotalTokens: settings.maxTotalTokens,
        preTurnRouting: settings.preTurnRouting,
        compat:
          settings.provider === 'openai-compat'
            ? (compatFlags.length ? overridesFromFormState(compatForm, compatFlags) : settings.compat)
            : undefined,
        presets: usesOpenAiCompatExtras(settings.provider)
          ? choiceFromPresetMode(presetMode, presetPinnedIdx, presetList, settings.presets)
          : undefined,
      }, {
        systemPrompt,
        execTimeoutSeconds: (() => {
          const parsed = Number(timeoutText);
          return timeoutText.trim() && Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
        })(),
      });
  };

  const handleSaveRef = useRef(handleSave);
  handleSaveRef.current = handleSave;
  const apiKeyRef = useRef<HTMLInputElement | null>(null);

  useImperativeHandle(ref, () => ({
    save: () => handleSaveRef.current(),
    focusApiKey: () => {
      const field = apiKeyRef.current;
      if (!field) return false;
      field.focus();
      return document.activeElement === field;
    },
  }), []);

  useEffect(() => {
    onReadyChange(!loading && Boolean(settings.model.trim()));
  }, [loading, settings.model, onReadyChange]);

  useEffect(() => {
    if (!loading && focusKey) apiKeyRef.current?.focus();
  }, [loading, focusKey]);

  return (
    <div className="space-y-3">
          {loading ? (
            <div className="flex items-center gap-2 py-2 text-xs text-agent-muted-foreground">
              <LuLoaderCircle className="h-4 w-4 animate-spin" />
              {t('Loading current settings...')}
            </div>
          ) : (
            <>
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-agent-muted-foreground">
                    {t('Provider')}
                  </label>
                  <select
                    aria-label={t('Provider')}
                    data-testid="llm-vendor-select"
                    value={selectedVendor?.id ?? 'custom'}
                    onChange={(e) => handleSwitchVendor(e.target.value)}
                    className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground focus:outline-none focus:ring-2 focus:ring-agent-foreground/30"
                  >
                    {featuredVendors.length > 0 && (
                      <optgroup label={t('Common')}>
                        {featuredVendors.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.label}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {otherVendors.length > 0 && (
                      <optgroup label={t('All')}>
                        {otherVendors.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.label}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                  <p className="mt-1.5 text-[0.6875rem] text-agent-muted-foreground">
                    {selectedVendor?.id === 'ollama'
                      ? t('Make sure `ollama serve` is running on this computer and you have run `ollama pull <model>`.')
                      : selectedVendor?.id === 'custom'
                        ? t('Any gateway compatible with OpenAI Chat Completions. For Anthropic / Gemini, pick the matching provider from the list above.')
                        : selectedVendor?.wireKind === 'anthropic'
                          ? t('Uses the native Anthropic Messages protocol.')
                          : selectedVendor?.wireKind === 'google'
                            ? t('Uses the native Google Gemini protocol.')
                            : selectedVendor?.wireKind === 'openai-responses'
                              ? t('Uses the OpenAI Responses API (e.g. xAI Grok).')
                              : t('A cloud or local gateway compatible with OpenAI Chat Completions.')}
                  </p>
                </div>

                <label className="block text-xs text-agent-muted-foreground">
                  {t('Display name')}
                  <input value={settings.label ?? ''} placeholder={selectedVendor?.label}
                    className="mt-1 h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-3"
                    onChange={(e) => setSettings({ ...settings, label: e.target.value })} />
                </label>

                <label className="flex items-start gap-2 rounded-agent-md border border-agent-border/70 bg-agent-muted/20 px-2.5 py-2 text-xs text-agent-foreground">
                  <input
                    type="checkbox"
                    data-testid="llm-connection-show-in-chat"
                    checked={settings.enabled}
                    disabled={saving || lockChatEnabled}
                    onChange={(e) => setSettings({ ...settings, enabled: e.target.checked })}
                    className="mt-0.5 h-3.5 w-3.5 accent-agent-foreground"
                  />
                  <span>
                    <span className="block font-medium">{t('Show in chat model picker')}</span>
                    <span className="mt-0.5 block text-[0.6875rem] text-agent-muted-foreground">
                      {t('Turn off for providers dedicated to image generation or other non-chat tasks.')}
                    </span>
                  </span>
                </label>

                <div>
                  <label className="mb-1.5 block text-xs font-medium text-agent-muted-foreground">
                    Base URL
                  </label>
                  <input
                    type="text"
                    aria-label="Base URL"
                    value={settings.baseUrl || ''}
                    onChange={(e) => {
                      const baseUrl = e.target.value;
                      const keepKey = origin(baseUrl) !== undefined && origin(baseUrl) === origin(settings.baseUrl);
                      if (!keepKey && settings.apiKey) setCleared(true);
                      setSettings({ ...settings, baseUrl, apiKey: keepKey ? settings.apiKey : '' });
                    }}
                    placeholder={
                      selectedVendor?.apiBaseUrl ||
                      (selectedVendor?.id === 'custom'
                        ? 'https://your-gateway.example/v1'
                        : t('This provider has no default URL. Enter it manually.'))
                    }
                    className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-3 text-xs text-agent-foreground focus:outline-none focus:ring-2 focus:ring-agent-foreground/30"
                  />
                  <p className="mt-1.5 text-[0.6875rem] text-agent-muted-foreground">
                    {selectedVendor?.apiBaseUrl
                      ? t('The provider default URL is filled in. Change it for a private deployment.')
                      : t('The catalog has no default URL. Enter it manually.')}
                  </p>
                </div>

                {settings.provider !== 'ollama' && (
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-agent-muted-foreground">
                      API Key
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        aria-label="API Key"
                        ref={apiKeyRef}
                        type="password"
                        // The failure card's 「打开模型设置」 targets this field:
                        // an authentication failure is fixed here, so the panel
                        // focuses it instead of leaving the reader to hunt.
                        data-settings-field="llm-api-key"
                        value={settings.apiKey || ''}
                        onChange={(e) =>
                          setSettings((prev) => ({ ...prev, apiKey: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (
                            e.key === 'Enter' &&
                            !e.nativeEvent.isComposing &&
                            settings.apiKey?.trim() &&
                            !saving &&
                            !loading
                          ) {
                            e.preventDefault();
                            void handleSave();
                          }
                        }}
                        placeholder={
                          selectedVendor?.id === 'custom'
                            ? t('sk-... (optional, can be blank for a private deployment)')
                            : t('sk-... (required, create one in the provider console)')
                        }
                        className="h-8 min-w-0 flex-1 rounded-agent-md border border-agent-border bg-agent-canvas px-3 text-xs text-agent-foreground focus:outline-none focus:ring-2 focus:ring-agent-foreground/30"
                      />
                      <button
                        type="button"
                        data-testid="llm-key-test"
                        title={t('Fetch the model catalog from the gateway once with the current URL and key')}
                        disabled={!settings.baseUrl?.trim() || keyTest.status === 'testing'}
                        onClick={() => void handleTestKey()}
                        className="inline-flex h-8 shrink-0 items-center justify-center rounded-agent-md border border-agent-border bg-agent-canvas px-3 text-xs font-medium text-agent-foreground transition-colors hover:bg-agent-foreground/5 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {keyTest.status === 'testing' ? (
                          <LuLoaderCircle className="h-4 w-4 animate-spin" />
                        ) : (
                          t('Test')
                        )}
                      </button>
                    </div>
                    {cleared && <p className="mt-1 text-xs text-amber-600">{t('The key was cleared because the provider changed.')}</p>}
                    <p
                      className={[
                        'mt-1.5 text-[0.6875rem]',
                        keyTest.status === 'fail'
                          ? 'text-agent-destructive'
                          : keyTest.status === 'idle' && !settings.apiKey?.trim()
                            ? 'text-amber-600'
                            : 'text-agent-muted-foreground',
                      ].join(' ')}
                    >
                      {keyTest.status === 'testing'
                        ? t('Verifying credentials…')
                        : keyTest.status === 'ok'
                          ? t('Credentials work. The gateway returned {count} models.', { count: keyTest.count })
                          : keyTest.status === 'fail'
                            ? t('Verification failed: {detail}', { detail: keyTest.detail })
                            : !settings.apiKey?.trim()
                              ? t(
                                  'No API key yet: create a key in the provider console (DeepSeek: platform.deepseek.com → API Keys), paste it in the box above, click "Test", and save once it passes.',
                                )
                              : t(
                                  'Web search is configured on the settings page: choose free search or a Tavily key. OpenAI can use this chat key for hosted search.',
                                )}
                    </p>
                  </div>
                )}

                <div>
                  <label className="mb-1.5 block text-xs font-medium text-agent-muted-foreground">
                    {t('Model')}
                  </label>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <ModelIdCombobox
                        value={settings.model}
                        options={modelOptions}
                        placeholder={liveEntries[0]?.id || catalogModels[0] || t('Choose or enter a model id')}
                        onChange={(model) => setSettings((prev) => ({ ...prev, model }))}
                      />
                    </div>
                    <button
                      type="button"
                      data-testid="llm-model-refresh"
                      title={t('Fetch the model list from the gateway again')}
                      aria-label={t('Refresh model catalog')}
                      disabled={!settings.baseUrl?.trim() || modelsRefreshing}
                      onClick={() => void handleRefreshModels()}
                      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-agent-md border border-agent-border bg-agent-canvas text-agent-muted-foreground transition-colors hover:bg-agent-foreground/5 hover:text-agent-foreground disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <LuRefreshCw className={`h-4 w-4 ${modelsRefreshing ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                  {(liveCatalogStatus === 'live' || liveCatalogStatus === 'stale') && (
                    <div
                      data-testid="llm-model-capabilities"
                      className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[0.6875rem] text-agent-muted-foreground"
                    >
                      <span>{t('Current')}</span>
                      {selectedEntry ? (
                        selectedKnownEmpty ? (
                          <span>{t('Text chat')}</span>
                        ) : (
                          <>
                            <ModelCapabilityChips entry={selectedEntry} detail />
                            {selectedEntry.capabilities === 'unknown' && (
                              <button
                                type="button"
                                data-testid="llm-model-catalog-sync-inline"
                                disabled={catalogSyncing}
                                onClick={() => void handleSyncCatalogInline()}
                                className="text-[0.6875rem] text-agent-foreground underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {catalogSyncing ? t('Updating catalog…') : t('Update capability catalog')}
                              </button>
                            )}
                          </>
                        )
                      ) : (
                        <span>{t('Capabilities unrecognized (not in the gateway catalog)')}</span>
                      )}
                    </div>
                  )}
                  {catalogSyncNote && selectedEntry?.capabilities === 'unknown' && (
                    <p
                      data-testid="llm-model-catalog-sync-note"
                      className="mt-1 text-[0.6875rem] text-agent-muted-foreground"
                    >
                      {catalogSyncNote}
                    </p>
                  )}
                  <p className="mt-1.5 text-[0.6875rem] text-agent-muted-foreground">
                    {liveCatalogStatus === 'live'
                      ? t('Fetched {count} models from the gateway. You can also type one in.', {
                          count: liveEntries.length,
                        })
                      : liveCatalogStatus === 'stale'
                        ? t('Failed to refresh the gateway catalog. Using the last cached copy; you can also type one in.')
                        : liveCatalogStatus === 'idle' && (settings.baseUrl || '').trim()
                          ? t('Fetching the model catalog from the gateway…')
                          : liveCatalogStatus === 'idle'
                            ? t('Enter a Base URL to fetch the gateway model catalog, or type a model in.')
                            : catalogModels.length > 0
                              ? t('Gateway catalog unavailable. Using the provider built-in list for now; you can also type one in.')
                              : t('Gateway catalog unavailable. Enter the model id directly.')}
                  </p>
                </div>

                {(() => {
                  const advancedBody = (
                    <div className="space-y-4">
                {usesOpenAiCompatExtras(settings.provider) && (
                  <div className="rounded-agent-md border border-agent-border/60 p-3 space-y-3">
                    <div>
                      <h4 className="text-xs font-semibold text-agent-muted-foreground uppercase tracking-wide">
                        {t('Vendor parameter presets')}
                      </h4>
                      <p className="mt-1 text-[0.6875rem] text-agent-muted-foreground">
                        {t(
                          'Fill requests automatically with the best sampling parameters from vendor docs (temperature / top_p / top_k, etc.).',
                        )}{' '}
                        {t(
                          '"Auto" matches the built-in registry by Base URL + model name. Explicit manual settings such as Temperature always take precedence over presets.',
                        )}
                      </p>
                    </div>
                    <div className="flex gap-1.5">
                      {(
                        [
                          { value: 'auto', label: 'Auto (recommended)' },
                          { value: 'off', label: 'Off' },
                          { value: 'pinned', label: 'Pick a preset' },
                        ] as { value: PresetMode; label: string }[]
                      ).map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          data-preset-mode={opt.value}
                          onClick={() => setPresetMode(opt.value)}
                          className={`h-7 flex-1 rounded-agent-md text-xs transition-all ${
                            presetMode === opt.value
                              ? 'bg-agent-foreground text-agent-canvas'
                              : 'bg-agent-muted text-agent-muted-foreground hover:text-agent-foreground'
                          }`}
                        >
                          {t(opt.label)}
                        </button>
                      ))}
                    </div>
                    {presetMode === 'pinned' &&
                      (presetList.length > 0 ? (
                        <select
                          value={presetPinnedIdx}
                          onChange={(e) => setPresetPinnedIdx(Number(e.target.value))}
                          className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground focus:outline-none focus:ring-2 focus:ring-agent-foreground/30"
                        >
                          {presetPinnedIdx === -1 && (
                            <option value={-1}>
                              {settings.presets?.override ? t('Custom (saved override)') : t('Select…')}
                            </option>
                          )}
                          {presetList.map((d, i) => (
                            <option key={i} value={i}>
                              {descriptorLabel(d)}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <p className="text-[0.6875rem] text-agent-muted-foreground">
                          {t('The preset registry comes from the sidecar. Nothing is available while the sidecar is not ready.')}
                        </p>
                      ))}
                    <p className="text-[0.6875rem] text-agent-muted-foreground/80" data-preset-preview>
                      {presetMode === 'off'
                        ? t('Off: vendor preset parameters are not sent.')
                        : presetMode === 'pinned'
                          ? t('Effective parameters: {summary}', {
                              summary: summarizePreset(
                                presetPinnedIdx >= 0 && presetList[presetPinnedIdx]
                                  ? overrideFromDescriptor(presetList[presetPinnedIdx])
                                  : (settings.presets?.override ?? null),
                              ),
                            })
                          : resolvedPreset
                            ? t('Matched preset: {summary}', { summary: summarizePreset(resolvedPreset) })
                            : t('The current Base URL + model match no preset. No extra sampling parameters are sent.')}
                    </p>
                  </div>
                )}

                {settings.provider === 'openai-compat' && (
                  <div className="rounded-agent-md border border-agent-border/60 p-3 space-y-3">
                    <div>
                      <h4 className="text-xs font-semibold text-agent-muted-foreground uppercase tracking-wide">
                        {t('Advanced compatibility flags (optional)')}
                      </h4>
                      <p className="mt-1 text-[0.6875rem] text-agent-muted-foreground">
                        {t(
                          'Change these only when the vendor gateway differs from the OpenAI protocol and auto-detection does not cover it. "Auto" = the framework matches known vendors by Base URL host name (DeepSeek / Moonshot / OpenRouter / DashScope) and falls back to OpenAI reference behavior otherwise.',
                        )}
                      </p>
                    </div>
                    {compatFlags.length === 0 ? (
                      <p className="text-[0.6875rem] text-agent-muted-foreground">
                        {t('The flag vocabulary comes from the sidecar. This stays empty while the sidecar is not ready; saving is not affected.')}
                      </p>
                    ) : (
                      compatFlags.map((flag) => (
                        <div key={flag.key} data-compat-flag={flag.key}>
                          <label className="mb-1 block text-xs font-medium text-agent-muted-foreground">
                            {flag.key}
                          </label>
                          {flag.kind === 'bool' ? (
                            <div className="flex gap-1.5">
                              {[
                                { value: COMPAT_AUTO, label: 'Auto' },
                                { value: 'true', label: 'Yes' },
                                { value: 'false', label: 'No' },
                              ].map((opt) => (
                                <button
                                  key={opt.value}
                                  type="button"
                                  onClick={() =>
                                    setCompatForm((prev) => ({ ...prev, [flag.key]: opt.value }))
                                  }
                                  className={`h-7 flex-1 rounded-agent-md text-xs transition-all ${
                                    (compatForm[flag.key] ?? COMPAT_AUTO) === opt.value
                                      ? 'bg-agent-foreground text-agent-canvas'
                                      : 'bg-agent-muted text-agent-muted-foreground hover:text-agent-foreground'
                                  }`}
                                >
                                  {t(opt.label)}
                                </button>
                              ))}
                            </div>
                          ) : flag.kind.startsWith('enum:') ? (
                            <select
                              value={compatForm[flag.key] ?? COMPAT_AUTO}
                              onChange={(e) =>
                                setCompatForm((prev) => ({ ...prev, [flag.key]: e.target.value }))
                              }
                              className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground focus:outline-none focus:ring-2 focus:ring-agent-foreground/30"
                            >
                              <option value={COMPAT_AUTO}>{t('Auto')}</option>
                              {flag.kind
                                .slice('enum:'.length)
                                .split(',')
                                .map((opt) => (
                                  <option key={opt} value={opt}>
                                    {opt}
                                  </option>
                                ))}
                            </select>
                          ) : (
                            <input
                              type="text"
                              value={compatForm[flag.key] === COMPAT_AUTO ? '' : (compatForm[flag.key] ?? '')}
                              onChange={(e) =>
                                setCompatForm((prev) => ({
                                  ...prev,
                                  [flag.key]: e.target.value || COMPAT_AUTO,
                                }))
                              }
                              placeholder={t('Comma-separated; blank = auto')}
                              className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground focus:outline-none focus:ring-2 focus:ring-agent-foreground/30"
                            />
                          )}
                          <p className="mt-1 text-[0.6875rem] text-agent-muted-foreground/80">
                            {flag.description}
                          </p>
                        </div>
                      ))
                    )}
                  </div>
                )}

                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <label className="text-xs font-medium text-agent-muted-foreground">
                      {t('Pre-turn tool routing')}
                    </label>
                    <div className="flex gap-1">
                      {(
                        [
                          { value: 'off', label: 'Off' },
                          { value: 'auto', label: 'Auto' },
                          { value: 'on', label: 'Always on' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          data-pre-turn-routing={opt.value}
                          onClick={() =>
                            setSettings((prev) => ({
                              ...prev,
                              preTurnRouting: opt.value === 'off' ? undefined : opt.value,
                            }))
                          }
                          className={`h-6 rounded-agent-md px-2.5 text-[0.6875rem] transition-all ${
                            (settings.preTurnRouting ?? 'off') === opt.value
                              ? 'bg-agent-foreground text-agent-canvas'
                              : 'bg-agent-muted text-agent-muted-foreground hover:text-agent-foreground'
                          }`}
                        >
                          {t(opt.label)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <p className="text-[0.6875rem] text-agent-muted-foreground">
                    {t(
                      'Off (default): frontier models choose tools directly without an extra pre-turn classification call. Auto: enables routing only for local Ollama / loopback models. Always on: forces a pre-turn classifier on every turn.',
                    )}
                  </p>
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <label className="text-xs font-medium text-agent-muted-foreground">
                      Temperature
                      {settings.temperature !== undefined && ` (${settings.temperature.toFixed(2)})`}
                    </label>
                    <div className="flex gap-1">
                      {(
                        [
                          { value: 'auto', label: 'Auto' },
                          { value: 'manual', label: 'Manual' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          data-temperature-mode={opt.value}
                          onClick={() =>
                            setSettings((prev) => ({
                              ...prev,
                              temperature:
                                opt.value === 'auto'
                                  ? undefined
                                  : (prev.temperature ?? resolvedPreset?.temperature ?? 0.3),
                            }))
                          }
                          className={`h-6 rounded-agent-md px-2.5 text-[0.6875rem] transition-all ${
                            (settings.temperature === undefined ? 'auto' : 'manual') === opt.value
                              ? 'bg-agent-foreground text-agent-canvas'
                              : 'bg-agent-muted text-agent-muted-foreground hover:text-agent-foreground'
                          }`}
                        >
                          {t(opt.label)}
                        </button>
                      ))}
                    </div>
                  </div>
                  {settings.temperature === undefined ? (
                    <p className="text-[0.6875rem] text-agent-muted-foreground">
                      {t(
                        'Auto: uses the preset temperature when a vendor preset matches{match}. Otherwise nothing is sent (the vendor server default applies). An explicit manual value takes precedence over the preset.',
                        {
                          match:
                            presetMode === 'auto' && resolvedPreset?.temperature != null
                              ? t(' (current match: {value})', { value: resolvedPreset.temperature })
                              : '',
                        },
                      )}
                    </p>
                  ) : (
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={settings.temperature}
                      onChange={(e) =>
                        setSettings((prev) => ({ ...prev, temperature: Number(e.target.value) }))
                      }
                      className="w-full"
                    />
                  )}
                </div>

                <div>
                  <label className="mb-1.5 block text-xs font-medium text-agent-muted-foreground">
                    {t('Local command timeout (seconds)')}
                  </label>
                  <input
                    type="number"
                    value={timeoutText}
                    placeholder={t('Blank = default (background 30s / terminal 60s)')}
                    onChange={(e) => setTimeoutText(e.target.value)}
                    className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-3 text-xs text-agent-foreground focus:outline-none focus:ring-2 focus:ring-agent-foreground/30"
                  />
                </div>

                <div>
                  <label className="mb-1.5 block text-xs font-medium text-agent-muted-foreground">
                    {t('Token budget limit')}
                  </label>
                  <input
                    type="number"
                    value={settings.maxTotalTokens ?? 60000}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10);
                      setSettings((prev) => ({ ...prev, maxTotalTokens: isNaN(val) ? undefined : val }));
                    }}
                    placeholder="60000"
                    className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-3 text-xs text-agent-foreground focus:outline-none focus:ring-2 focus:ring-agent-foreground/30"
                  />
                  <p className="mt-1.5 text-[0.6875rem] text-agent-muted-foreground">
                    {t(
                      'Maximum tokens a single conversation may consume in total (default 60,000). It stops automatically when the limit is exceeded, to prevent endless model loops or unexpected token usage.',
                    )}
                  </p>
                </div>

                    </div>
                  );
                  if (!collapseAdvanced) return advancedBody;
                  return (
                    <SettingDisclosure
                      title={t('Advanced parameters & compatibility')}
                      summary={`${t('Token budget limit')}: ${(settings.maxTotalTokens ?? 60000).toLocaleString()}`}
                      defaultOpen={false}
                      testId="llm-advanced-disclosure"
                    >
                      {advancedBody}
                    </SettingDisclosure>
                  );
                })()}
            </>
          )}

          {showFooterSave && (
            <div className="flex justify-end">
              <SettingsSaveButton
                testId="llm-settings-save"
                saving={saving}
                savedOk={false}
                disabled={saving || loading || !settings.model.trim()}
                onClick={() => void handleSave()}
              />
            </div>
          )}
    </div>
  );
});

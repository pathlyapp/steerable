import { useEffect, useState } from 'react';
import {
  LuChevronDown,
  LuChevronRight,
  LuLoaderCircle,
  LuPlus,
  LuRefreshCw,
} from 'react-icons/lu';
import { t } from '@/i18n';
import {
  getLlmModels,
  testAsrCapability,
  testEmbeddingCapability,
  testTtsCapability,
  testVisionCapability,
  type AsrCapabilityBinding,
  type AsrProtocol,
  type AsrTestResult,
  type EmbeddingCapabilityBinding,
  type EmbeddingProtocol,
  type EmbeddingTestResult,
  type GatewayModelEntry,
  type LlmConnection,
  type TtsCapabilityBinding,
  type TtsOutputFormat,
  type TtsProtocol,
  type TtsTestResult,
  type VisionCapabilityBinding,
  type VisionProtocol,
  type VisionTestResult,
} from '@/lib/local-api';
import type { VendorOption } from './llm-vendors';

function connectionDisplayName(connection: LlmConnection, vendors: VendorOption[]): string {
  const base =
    connection.label ||
    vendors.find((v) => v.id === connection.vendorId)?.label ||
    connection.vendorId ||
    connection.provider;
  if (!connection.baseUrl) return base;
  try {
    return `${base} (${new URL(connection.baseUrl).host})`;
  } catch {
    return base;
  }
}

function ProviderModelFields({
  slotPrefix,
  connections,
  vendors,
  connectionId,
  onConnectionChange,
  model,
  onModelChange,
  placeholder,
  models,
  loadingModels,
  onRefreshModels,
  onAddNewProvider,
  saving,
  modalityBadge,
}: {
  slotPrefix: string;
  connections: LlmConnection[];
  vendors: VendorOption[];
  connectionId: string;
  onConnectionChange: (next: string) => void;
  model: string;
  onModelChange: (next: string) => void;
  placeholder: string;
  models: GatewayModelEntry[];
  loadingModels: boolean;
  onRefreshModels: () => void;
  onAddNewProvider: () => void;
  saving: boolean;
  modalityBadge?: (entry: GatewayModelEntry) => string | null;
}) {
  const listId = `llm-${slotPrefix}-model-list`;
  const selectedMeta = models.find((m) => m.id === model);
  const badgeText = selectedMeta && modalityBadge ? modalityBadge(selectedMeta) : null;

  return (
    <div className="space-y-2">
      <div className="space-y-1">
        <span className="block text-[0.6875rem] font-medium text-agent-muted-foreground">
          {t('Provider')}
        </span>
        <div className="flex items-center gap-1.5">
          <select
            data-testid={`llm-cap-${slotPrefix}-provider`}
            value={connectionId}
            disabled={saving}
            onChange={(e) => onConnectionChange(e.target.value)}
            className="h-8 min-w-0 flex-1 rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
          >
            {connections.map((conn) => (
              <option key={conn.id} value={conn.id}>
                {connectionDisplayName(conn, vendors)}
              </option>
            ))}
          </select>
          <button
            type="button"
            data-testid={`llm-cap-${slotPrefix}-new-provider`}
            disabled={saving}
            onClick={onAddNewProvider}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-agent-md border border-agent-border px-2 text-xs text-agent-foreground hover:bg-agent-muted"
          >
            <LuPlus className="h-3.5 w-3.5" />
            {t('New provider')}
          </button>
        </div>
      </div>

      <div className="space-y-1">
        <span className="block text-[0.6875rem] font-medium text-agent-muted-foreground">
          {t('Model')}
        </span>
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            list={listId}
            data-testid={`llm-cap-${slotPrefix}-model`}
            value={model}
            disabled={saving}
            placeholder={placeholder}
            onChange={(e) => onModelChange(e.target.value)}
            className="h-8 min-w-0 flex-1 rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 text-xs text-agent-foreground"
          />
          <datalist id={listId}>
            {models.map((entry) => {
              const hint = modalityBadge ? modalityBadge(entry) : null;
              return (
                <option key={entry.id} value={entry.id}>
                  {hint ? `${entry.id} (${hint})` : entry.id}
                </option>
              );
            })}
          </datalist>
          <button
            type="button"
            data-testid={`llm-cap-${slotPrefix}-refresh-models`}
            disabled={saving || loadingModels || !connectionId}
            onClick={onRefreshModels}
            aria-label={t('Refresh models')}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-agent-md border border-agent-border text-agent-muted-foreground hover:bg-agent-muted disabled:opacity-50"
          >
            <LuRefreshCw className={`h-3.5 w-3.5 ${loadingModels ? 'animate-spin' : ''}`} />
          </button>
        </div>
        {badgeText && (
          <p className="text-[0.6875rem] text-emerald-600 dark:text-emerald-400">{badgeText}</p>
        )}
      </div>
    </div>
  );
}

export function VisionSlotEditor({
  connections,
  defaultConnectionId,
  vendors,
  binding,
  saving,
  onSave,
  onCancel,
  onAddNewProvider,
}: {
  connections: LlmConnection[];
  defaultConnectionId: string;
  vendors: VendorOption[];
  binding?: VisionCapabilityBinding;
  saving: boolean;
  onSave: (next: VisionCapabilityBinding | undefined) => Promise<void>;
  onCancel: () => void;
  onAddNewProvider: () => void;
}) {
  const initialMode = binding?.mode ?? (binding?.connectionId ? 'custom' : 'follow_chat');
  const [enabled, setEnabled] = useState(binding ? binding.enabled : true);
  const [mode, setMode] = useState<'follow_chat' | 'custom'>(initialMode);
  const [connectionId, setConnectionId] = useState(
    binding?.connectionId ?? defaultConnectionId ?? connections[0]?.id ?? '',
  );
  const [model, setModel] = useState(
    binding?.model ??
      connections.find((c) => c.id === (binding?.connectionId ?? defaultConnectionId))?.model ??
      '',
  );
  const [protocol, setProtocol] = useState<VisionProtocol>(binding?.protocol ?? 'auto');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [models, setModels] = useState<GatewayModelEntry[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<VisionTestResult | null>(null);
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    setTestResult(null);
    setValidationError('');
  }, [mode, connectionId, model, protocol]);

  const loadModels = async (refresh = false) => {
    if (mode !== 'custom' || !connectionId) return;
    setLoadingModels(true);
    try {
      const catalog = await getLlmModels({
        connectionId,
        capability: 'vision',
        ...(refresh ? { refresh: true } : {}),
      });
      setModels(catalog?.models ?? []);
    } catch {
      setModels([]);
    } finally {
      setLoadingModels(false);
    }
  };

  useEffect(() => {
    void loadModels(false);
  }, [mode, connectionId]);

  const defaultConn =
    connections.find((c) => c.id === defaultConnectionId) ?? connections[0];

  const handleTest = async () => {
    const effectiveConnId = mode === 'custom' ? connectionId : defaultConn?.id ?? '';
    const effectiveModel = mode === 'custom' ? model.trim() : defaultConn?.model ?? '';
    if (!effectiveConnId || !effectiveModel) {
      setValidationError(t('Select a provider and model first.'));
      return;
    }
    setValidationError('');
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testVisionCapability({
        connectionId: effectiveConnId,
        model: effectiveModel,
        protocol,
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        protocol: 'openai-vision',
        durationMs: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (mode === 'custom') {
      const trimmedModel = model.trim();
      if (!connectionId || !trimmedModel) {
        if (!enabled && !binding) {
          onCancel();
          return;
        }
        setValidationError(t('Select a provider and model first.'));
        return;
      }
      setValidationError('');
      await onSave({
        enabled,
        mode: 'custom',
        connectionId,
        model: trimmedModel,
        ...(protocol !== 'auto' ? { protocol } : {}),
      });
      return;
    }
    setValidationError('');
    await onSave({
      enabled,
      mode: 'follow_chat',
      ...(protocol !== 'auto' ? { protocol } : {}),
    });
  };

  return (
    <div
      data-testid="llm-cap-vision-editor"
      className="mt-2.5 space-y-3 border-t border-agent-border pt-2.5"
    >
      <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-agent-foreground">
        <input
          type="checkbox"
          data-testid="llm-cap-vision-enabled"
          checked={enabled}
          disabled={saving}
          onChange={(e) => setEnabled(e.target.checked)}
          className="h-3.5 w-3.5 accent-agent-foreground"
        />
        <span>{t('Allow Agent to inspect rendered layouts and visual deliverables.')}</span>
      </label>

      <div className="flex items-center gap-3 text-xs">
        <label className="inline-flex cursor-pointer items-center gap-1.5">
          <input
            type="radio"
            name="vision-mode"
            data-testid="llm-cap-vision-mode-follow"
            checked={mode === 'follow_chat'}
            disabled={saving}
            onChange={() => setMode('follow_chat')}
            className="accent-agent-foreground"
          />
          <span>{t('Follow chat model')}</span>
        </label>
        <label className="inline-flex cursor-pointer items-center gap-1.5">
          <input
            type="radio"
            name="vision-mode"
            data-testid="llm-cap-vision-mode-custom"
            checked={mode === 'custom'}
            disabled={saving}
            onChange={() => setMode('custom')}
            className="accent-agent-foreground"
          />
          <span>{t('Specify model')}</span>
        </label>
      </div>

      {mode === 'custom' && (
        <ProviderModelFields
          slotPrefix="vision"
          connections={connections}
          vendors={vendors}
          connectionId={connectionId}
          onConnectionChange={(nextId) => {
            setConnectionId(nextId);
            const target = connections.find((c) => c.id === nextId);
            if (target && !model.trim()) setModel(target.model);
          }}
          model={model}
          onModelChange={setModel}
          placeholder="gpt-4o"
          models={models}
          loadingModels={loadingModels}
          onRefreshModels={() => void loadModels(true)}
          onAddNewProvider={onAddNewProvider}
          saving={saving}
          modalityBadge={(entry) =>
            entry.modalities?.includes('image') ? t('Image input') : null
          }
        />
      )}

      <div>
        <button
          type="button"
          data-testid="llm-cap-vision-advanced-toggle"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="inline-flex items-center gap-1 text-[0.6875rem] font-medium text-agent-muted-foreground hover:text-agent-foreground"
        >
          {advancedOpen ? (
            <LuChevronDown className="h-3.5 w-3.5" />
          ) : (
            <LuChevronRight className="h-3.5 w-3.5" />
          )}
          {t('Advanced')}
        </button>

        {advancedOpen && (
          <div className="mt-2 grid grid-cols-1 gap-2 rounded-agent-md bg-agent-muted/40 p-2.5 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[0.6875rem] text-agent-muted-foreground">
                {t('API protocol')}
              </span>
              <select
                data-testid="llm-cap-vision-protocol"
                value={protocol}
                disabled={saving}
                onChange={(e) => setProtocol(e.target.value as VisionProtocol)}
                className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
              >
                <option value="auto">{t('Auto-detect')}</option>
                <option value="openai-vision">{t('OpenAI Vision (Chat Completions)')}</option>
                <option value="anthropic-vision">{t('Anthropic Messages Vision')}</option>
                <option value="gemini-vision">{t('Gemini Multimodal Vision')}</option>
              </select>
            </label>
          </div>
        )}
      </div>

      {validationError && (
        <p role="alert" className="text-[0.6875rem] text-agent-destructive">
          {validationError}
        </p>
      )}

      {testResult && (
        <div
          data-testid="llm-cap-vision-test-result"
          className={`rounded-agent-md border p-2 text-[0.6875rem] ${
            testResult.ok
              ? 'border-emerald-500/30 bg-emerald-500/5 text-agent-foreground'
              : 'border-agent-destructive/40 bg-agent-destructive/5 text-agent-destructive'
          }`}
        >
          {testResult.ok
            ? t('Test succeeded ({seconds}s · {detail})', {
                seconds: (testResult.durationMs / 1000).toFixed(1),
                detail: testResult.summary || testResult.protocol,
              })
            : testResult.error}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <button
          type="button"
          data-testid="llm-cap-vision-test"
          disabled={
            saving ||
            testing ||
            (mode === 'custom' ? !connectionId || !model.trim() : !defaultConn)
          }
          onClick={() => void handleTest()}
          className="inline-flex h-7 items-center gap-1.5 rounded-agent-md border border-agent-border px-2.5 text-xs text-agent-foreground hover:bg-agent-muted disabled:opacity-50"
        >
          {testing && <LuLoaderCircle className="h-3.5 w-3.5 animate-spin" />}
          {testing ? t('Testing visual inspection…') : t('Test visual inspection')}
        </button>

        <div className="flex items-center gap-1.5">
          {binding && (
            <button
              type="button"
              data-testid="llm-cap-vision-clear"
              disabled={saving}
              onClick={() => void onSave(undefined)}
              className="h-7 rounded-agent-md px-2 text-xs text-agent-muted-foreground hover:text-agent-destructive"
            >
              {t('Clear')}
            </button>
          )}
          <button
            type="button"
            disabled={saving}
            onClick={onCancel}
            className="h-7 rounded-agent-md border border-agent-border px-2.5 text-xs text-agent-muted-foreground hover:bg-agent-muted"
          >
            {t('Cancel')}
          </button>
          <button
            type="button"
            data-testid="llm-cap-vision-save"
            disabled={saving}
            onClick={() => void handleSave()}
            className="h-7 rounded-agent-md bg-agent-foreground px-3 text-xs font-medium text-agent-canvas hover:opacity-90 disabled:opacity-50"
          >
            {t('Save')}
          </button>
        </div>
      </div>
    </div>
  );
}

export function EmbeddingSlotEditor({
  connections,
  vendors,
  binding,
  saving,
  onSave,
  onCancel,
  onAddNewProvider,
}: {
  connections: LlmConnection[];
  vendors: VendorOption[];
  binding?: EmbeddingCapabilityBinding;
  saving: boolean;
  onSave: (next: EmbeddingCapabilityBinding | undefined) => Promise<void>;
  onCancel: () => void;
  onAddNewProvider: () => void;
}) {
  const [enabled, setEnabled] = useState(binding ? binding.enabled : true);
  const [connectionId, setConnectionId] = useState(
    binding?.connectionId ?? connections[0]?.id ?? '',
  );
  const [model, setModel] = useState(binding?.model ?? '');
  const [protocol, setProtocol] = useState<EmbeddingProtocol>(binding?.protocol ?? 'auto');
  const [dimensionsText, setDimensionsText] = useState(
    binding?.dimensions ? String(binding.dimensions) : '',
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [models, setModels] = useState<GatewayModelEntry[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<EmbeddingTestResult | null>(null);
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    setTestResult(null);
    setValidationError('');
  }, [connectionId, model, protocol, dimensionsText]);

  const loadModels = async (refresh = false) => {
    if (!connectionId) return;
    setLoadingModels(true);
    try {
      const catalog = await getLlmModels({
        connectionId,
        capability: 'embedding',
        ...(refresh ? { refresh: true } : {}),
      });
      setModels(catalog?.models ?? []);
    } catch {
      setModels([]);
    } finally {
      setLoadingModels(false);
    }
  };

  useEffect(() => {
    void loadModels(false);
  }, [connectionId]);

  const parsedDimensions = () => {
    if (!dimensionsText.trim()) return undefined;
    const n = Number(dimensionsText);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  };

  const handleTest = async () => {
    if (!connectionId || !model.trim()) {
      setValidationError(t('Select a provider and model first.'));
      return;
    }
    setValidationError('');
    setTesting(true);
    setTestResult(null);
    try {
      const dims = parsedDimensions();
      const res = await testEmbeddingCapability({
        connectionId,
        model: model.trim(),
        protocol,
        ...(dims ? { dimensions: dims } : {}),
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        protocol: 'openai-embeddings',
        durationMs: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    const trimmedModel = model.trim();
    if (!connectionId || !trimmedModel) {
      if (!enabled && !binding) {
        onCancel();
        return;
      }
      setValidationError(t('Select a provider and model first.'));
      return;
    }
    setValidationError('');
    const dims = parsedDimensions();
    await onSave({
      enabled,
      connectionId,
      model: trimmedModel,
      ...(protocol !== 'auto' ? { protocol } : {}),
      ...(dims ? { dimensions: dims } : {}),
    });
  };

  return (
    <div
      data-testid="llm-cap-embedding-editor"
      className="mt-2.5 space-y-3 border-t border-agent-border pt-2.5"
    >
      <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-agent-foreground">
        <input
          type="checkbox"
          data-testid="llm-cap-embedding-enabled"
          checked={enabled}
          disabled={saving}
          onChange={(e) => setEnabled(e.target.checked)}
          className="h-3.5 w-3.5 accent-agent-foreground"
        />
        <span>{t('Allow Agent to generate semantic vector embeddings.')}</span>
      </label>

      <ProviderModelFields
        slotPrefix="embedding"
        connections={connections}
        vendors={vendors}
        connectionId={connectionId}
        onConnectionChange={setConnectionId}
        model={model}
        onModelChange={setModel}
        placeholder="text-embedding-3-small"
        models={models}
        loadingModels={loadingModels}
        onRefreshModels={() => void loadModels(true)}
        onAddNewProvider={onAddNewProvider}
        saving={saving}
      />

      <div>
        <button
          type="button"
          data-testid="llm-cap-embedding-advanced-toggle"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="inline-flex items-center gap-1 text-[0.6875rem] font-medium text-agent-muted-foreground hover:text-agent-foreground"
        >
          {advancedOpen ? (
            <LuChevronDown className="h-3.5 w-3.5" />
          ) : (
            <LuChevronRight className="h-3.5 w-3.5" />
          )}
          {t('Advanced')}
        </button>

        {advancedOpen && (
          <div className="mt-2 grid grid-cols-1 gap-2 rounded-agent-md bg-agent-muted/40 p-2.5 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[0.6875rem] text-agent-muted-foreground">
                {t('API protocol')}
              </span>
              <select
                data-testid="llm-cap-embedding-protocol"
                value={protocol}
                disabled={saving}
                onChange={(e) => setProtocol(e.target.value as EmbeddingProtocol)}
                className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
              >
                <option value="auto">{t('Auto-detect')}</option>
                <option value="openai-embeddings">{t('OpenAI Embeddings API')}</option>
                <option value="gemini-embeddings">{t('Gemini Embeddings API')}</option>
                <option value="ollama-embeddings">{t('Ollama Embeddings API')}</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span className="text-[0.6875rem] text-agent-muted-foreground">
                {t('Vector dimensions (optional)')}
              </span>
              <input
                type="number"
                data-testid="llm-cap-embedding-dimensions"
                value={dimensionsText}
                disabled={saving}
                placeholder={t('Model default')}
                onChange={(e) => setDimensionsText(e.target.value)}
                className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
              />
            </label>
          </div>
        )}
      </div>

      {validationError && (
        <p role="alert" className="text-[0.6875rem] text-agent-destructive">
          {validationError}
        </p>
      )}

      {testResult && (
        <div
          data-testid="llm-cap-embedding-test-result"
          className={`rounded-agent-md border p-2 text-[0.6875rem] ${
            testResult.ok
              ? 'border-emerald-500/30 bg-emerald-500/5 text-agent-foreground'
              : 'border-agent-destructive/40 bg-agent-destructive/5 text-agent-destructive'
          }`}
        >
          {testResult.ok
            ? t('Test succeeded ({seconds}s · {detail})', {
                seconds: (testResult.durationMs / 1000).toFixed(1),
                detail: testResult.dimensions
                  ? `${testResult.dimensions}d`
                  : testResult.protocol,
              })
            : testResult.error}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <button
          type="button"
          data-testid="llm-cap-embedding-test"
          disabled={saving || testing || !connectionId || !model.trim()}
          onClick={() => void handleTest()}
          className="inline-flex h-7 items-center gap-1.5 rounded-agent-md border border-agent-border px-2.5 text-xs text-agent-foreground hover:bg-agent-muted disabled:opacity-50"
        >
          {testing && <LuLoaderCircle className="h-3.5 w-3.5 animate-spin" />}
          {testing ? t('Testing embeddings…') : t('Test embeddings')}
        </button>

        <div className="flex items-center gap-1.5">
          {binding && (
            <button
              type="button"
              data-testid="llm-cap-embedding-clear"
              disabled={saving}
              onClick={() => void onSave(undefined)}
              className="h-7 rounded-agent-md px-2 text-xs text-agent-muted-foreground hover:text-agent-destructive"
            >
              {t('Clear')}
            </button>
          )}
          <button
            type="button"
            disabled={saving}
            onClick={onCancel}
            className="h-7 rounded-agent-md border border-agent-border px-2.5 text-xs text-agent-muted-foreground hover:bg-agent-muted"
          >
            {t('Cancel')}
          </button>
          <button
            type="button"
            data-testid="llm-cap-embedding-save"
            disabled={saving}
            onClick={() => void handleSave()}
            className="h-7 rounded-agent-md bg-agent-foreground px-3 text-xs font-medium text-agent-canvas hover:opacity-90 disabled:opacity-50"
          >
            {t('Save')}
          </button>
        </div>
      </div>
    </div>
  );
}

export function AsrSlotEditor({
  connections,
  vendors,
  binding,
  saving,
  onSave,
  onCancel,
  onAddNewProvider,
}: {
  connections: LlmConnection[];
  vendors: VendorOption[];
  binding?: AsrCapabilityBinding;
  saving: boolean;
  onSave: (next: AsrCapabilityBinding | undefined) => Promise<void>;
  onCancel: () => void;
  onAddNewProvider: () => void;
}) {
  const [enabled, setEnabled] = useState(binding ? binding.enabled : true);
  const [connectionId, setConnectionId] = useState(
    binding?.connectionId ?? connections[0]?.id ?? '',
  );
  const [model, setModel] = useState(binding?.model ?? '');
  const [protocol, setProtocol] = useState<AsrProtocol>(binding?.protocol ?? 'auto');
  const [language, setLanguage] = useState(binding?.language ?? '');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [models, setModels] = useState<GatewayModelEntry[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AsrTestResult | null>(null);
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    setTestResult(null);
    setValidationError('');
  }, [connectionId, model, protocol, language]);

  const loadModels = async (refresh = false) => {
    if (!connectionId) return;
    setLoadingModels(true);
    try {
      const catalog = await getLlmModels({
        connectionId,
        capability: 'asr',
        ...(refresh ? { refresh: true } : {}),
      });
      setModels(catalog?.models ?? []);
    } catch {
      setModels([]);
    } finally {
      setLoadingModels(false);
    }
  };

  useEffect(() => {
    void loadModels(false);
  }, [connectionId]);

  const handleTest = async () => {
    if (!connectionId || !model.trim()) {
      setValidationError(t('Select a provider and model first.'));
      return;
    }
    setValidationError('');
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testAsrCapability({
        connectionId,
        model: model.trim(),
        protocol,
        ...(language.trim() ? { language: language.trim() } : {}),
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        protocol: 'openai-audio-transcriptions',
        durationMs: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    const trimmedModel = model.trim();
    if (!connectionId || !trimmedModel) {
      if (!enabled && !binding) {
        onCancel();
        return;
      }
      setValidationError(t('Select a provider and model first.'));
      return;
    }
    setValidationError('');
    await onSave({
      enabled,
      connectionId,
      model: trimmedModel,
      ...(protocol !== 'auto' ? { protocol } : {}),
      ...(language.trim() ? { language: language.trim() } : {}),
    });
  };

  return (
    <div
      data-testid="llm-cap-asr-editor"
      className="mt-2.5 space-y-3 border-t border-agent-border pt-2.5"
    >
      <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-agent-foreground">
        <input
          type="checkbox"
          data-testid="llm-cap-asr-enabled"
          checked={enabled}
          disabled={saving}
          onChange={(e) => setEnabled(e.target.checked)}
          className="h-3.5 w-3.5 accent-agent-foreground"
        />
        <span>{t('Allow Agent to transcribe speech audio files into text.')}</span>
      </label>

      <ProviderModelFields
        slotPrefix="asr"
        connections={connections}
        vendors={vendors}
        connectionId={connectionId}
        onConnectionChange={setConnectionId}
        model={model}
        onModelChange={setModel}
        placeholder="whisper-1"
        models={models}
        loadingModels={loadingModels}
        onRefreshModels={() => void loadModels(true)}
        onAddNewProvider={onAddNewProvider}
        saving={saving}
        modalityBadge={(entry) =>
          entry.modalities?.includes('audio') ? t('Audio input') : null
        }
      />

      <div>
        <button
          type="button"
          data-testid="llm-cap-asr-advanced-toggle"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="inline-flex items-center gap-1 text-[0.6875rem] font-medium text-agent-muted-foreground hover:text-agent-foreground"
        >
          {advancedOpen ? (
            <LuChevronDown className="h-3.5 w-3.5" />
          ) : (
            <LuChevronRight className="h-3.5 w-3.5" />
          )}
          {t('Advanced')}
        </button>

        {advancedOpen && (
          <div className="mt-2 grid grid-cols-1 gap-2 rounded-agent-md bg-agent-muted/40 p-2.5 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[0.6875rem] text-agent-muted-foreground">
                {t('API protocol')}
              </span>
              <select
                data-testid="llm-cap-asr-protocol"
                value={protocol}
                disabled={saving}
                onChange={(e) => setProtocol(e.target.value as AsrProtocol)}
                className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
              >
                <option value="auto">{t('Auto-detect')}</option>
                <option value="openai-audio-transcriptions">
                  {t('OpenAI Audio Transcriptions')}
                </option>
                <option value="gemini-audio">{t('Gemini Multimodal Audio')}</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span className="text-[0.6875rem] text-agent-muted-foreground">
                {t('Language hint (optional)')}
              </span>
              <input
                type="text"
                data-testid="llm-cap-asr-language"
                value={language}
                disabled={saving}
                placeholder={t('Auto-detect (e.g. zh, en)')}
                onChange={(e) => setLanguage(e.target.value)}
                className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
              />
            </label>
          </div>
        )}
      </div>

      {validationError && (
        <p role="alert" className="text-[0.6875rem] text-agent-destructive">
          {validationError}
        </p>
      )}

      {testResult && (
        <div
          data-testid="llm-cap-asr-test-result"
          className={`rounded-agent-md border p-2 text-[0.6875rem] ${
            testResult.ok
              ? 'border-emerald-500/30 bg-emerald-500/5 text-agent-foreground'
              : 'border-agent-destructive/40 bg-agent-destructive/5 text-agent-destructive'
          }`}
        >
          {testResult.ok
            ? t('Test succeeded ({seconds}s · {detail})', {
                seconds: (testResult.durationMs / 1000).toFixed(1),
                detail: testResult.text || testResult.protocol,
              })
            : testResult.error}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <button
          type="button"
          data-testid="llm-cap-asr-test"
          disabled={saving || testing || !connectionId || !model.trim()}
          onClick={() => void handleTest()}
          className="inline-flex h-7 items-center gap-1.5 rounded-agent-md border border-agent-border px-2.5 text-xs text-agent-foreground hover:bg-agent-muted disabled:opacity-50"
        >
          {testing && <LuLoaderCircle className="h-3.5 w-3.5 animate-spin" />}
          {testing ? t('Testing speech recognition…') : t('Test speech recognition')}
        </button>

        <div className="flex items-center gap-1.5">
          {binding && (
            <button
              type="button"
              data-testid="llm-cap-asr-clear"
              disabled={saving}
              onClick={() => void onSave(undefined)}
              className="h-7 rounded-agent-md px-2 text-xs text-agent-muted-foreground hover:text-agent-destructive"
            >
              {t('Clear')}
            </button>
          )}
          <button
            type="button"
            disabled={saving}
            onClick={onCancel}
            className="h-7 rounded-agent-md border border-agent-border px-2.5 text-xs text-agent-muted-foreground hover:bg-agent-muted"
          >
            {t('Cancel')}
          </button>
          <button
            type="button"
            data-testid="llm-cap-asr-save"
            disabled={saving}
            onClick={() => void handleSave()}
            className="h-7 rounded-agent-md bg-agent-foreground px-3 text-xs font-medium text-agent-canvas hover:opacity-90 disabled:opacity-50"
          >
            {t('Save')}
          </button>
        </div>
      </div>
    </div>
  );
}

export function TtsSlotEditor({
  connections,
  vendors,
  binding,
  saving,
  onSave,
  onCancel,
  onAddNewProvider,
}: {
  connections: LlmConnection[];
  vendors: VendorOption[];
  binding?: TtsCapabilityBinding;
  saving: boolean;
  onSave: (next: TtsCapabilityBinding | undefined) => Promise<void>;
  onCancel: () => void;
  onAddNewProvider: () => void;
}) {
  const [enabled, setEnabled] = useState(binding ? binding.enabled : true);
  const [connectionId, setConnectionId] = useState(
    binding?.connectionId ?? connections[0]?.id ?? '',
  );
  const [model, setModel] = useState(binding?.model ?? '');
  const [protocol, setProtocol] = useState<TtsProtocol>(binding?.protocol ?? 'auto');
  const [voice, setVoice] = useState(binding?.voice ?? 'alloy');
  const [outputFormat, setOutputFormat] = useState<TtsOutputFormat>(
    binding?.outputFormat ?? 'mp3',
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [models, setModels] = useState<GatewayModelEntry[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TtsTestResult | null>(null);
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    setTestResult(null);
    setValidationError('');
  }, [connectionId, model, protocol, voice, outputFormat]);

  const loadModels = async (refresh = false) => {
    if (!connectionId) return;
    setLoadingModels(true);
    try {
      const catalog = await getLlmModels({
        connectionId,
        capability: 'tts',
        ...(refresh ? { refresh: true } : {}),
      });
      setModels(catalog?.models ?? []);
    } catch {
      setModels([]);
    } finally {
      setLoadingModels(false);
    }
  };

  useEffect(() => {
    void loadModels(false);
  }, [connectionId]);

  const handleTest = async () => {
    if (!connectionId || !model.trim()) {
      setValidationError(t('Select a provider and model first.'));
      return;
    }
    setValidationError('');
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testTtsCapability({
        connectionId,
        model: model.trim(),
        protocol,
        ...(voice.trim() ? { voice: voice.trim() } : {}),
        outputFormat,
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        protocol: 'openai-audio-speech',
        durationMs: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    const trimmedModel = model.trim();
    if (!connectionId || !trimmedModel) {
      if (!enabled && !binding) {
        onCancel();
        return;
      }
      setValidationError(t('Select a provider and model first.'));
      return;
    }
    setValidationError('');
    await onSave({
      enabled,
      connectionId,
      model: trimmedModel,
      ...(protocol !== 'auto' ? { protocol } : {}),
      ...(voice.trim() ? { voice: voice.trim() } : {}),
      outputFormat,
    });
  };

  return (
    <div
      data-testid="llm-cap-tts-editor"
      className="mt-2.5 space-y-3 border-t border-agent-border pt-2.5"
    >
      <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-agent-foreground">
        <input
          type="checkbox"
          data-testid="llm-cap-tts-enabled"
          checked={enabled}
          disabled={saving}
          onChange={(e) => setEnabled(e.target.checked)}
          className="h-3.5 w-3.5 accent-agent-foreground"
        />
        <span>{t('Allow Agent to synthesize spoken audio files from text.')}</span>
      </label>

      <ProviderModelFields
        slotPrefix="tts"
        connections={connections}
        vendors={vendors}
        connectionId={connectionId}
        onConnectionChange={setConnectionId}
        model={model}
        onModelChange={setModel}
        placeholder="gpt-4o-mini-tts"
        models={models}
        loadingModels={loadingModels}
        onRefreshModels={() => void loadModels(true)}
        onAddNewProvider={onAddNewProvider}
        saving={saving}
        modalityBadge={(entry) =>
          entry.outputModalities?.includes('audio') ? t('Audio output') : null
        }
      />

      <div>
        <button
          type="button"
          data-testid="llm-cap-tts-advanced-toggle"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="inline-flex items-center gap-1 text-[0.6875rem] font-medium text-agent-muted-foreground hover:text-agent-foreground"
        >
          {advancedOpen ? (
            <LuChevronDown className="h-3.5 w-3.5" />
          ) : (
            <LuChevronRight className="h-3.5 w-3.5" />
          )}
          {t('Advanced')}
        </button>

        {advancedOpen && (
          <div className="mt-2 grid grid-cols-1 gap-2 rounded-agent-md bg-agent-muted/40 p-2.5 sm:grid-cols-3">
            <label className="block space-y-1">
              <span className="text-[0.6875rem] text-agent-muted-foreground">
                {t('API protocol')}
              </span>
              <select
                data-testid="llm-cap-tts-protocol"
                value={protocol}
                disabled={saving}
                onChange={(e) => setProtocol(e.target.value as TtsProtocol)}
                className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
              >
                <option value="auto">{t('Auto-detect')}</option>
                <option value="openai-audio-speech">{t('OpenAI Audio Speech')}</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span className="text-[0.6875rem] text-agent-muted-foreground">
                {t('Default voice')}
              </span>
              <input
                type="text"
                data-testid="llm-cap-tts-voice"
                value={voice}
                disabled={saving}
                placeholder="alloy"
                onChange={(e) => setVoice(e.target.value)}
                className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[0.6875rem] text-agent-muted-foreground">
                {t('Audio format')}
              </span>
              <select
                data-testid="llm-cap-tts-format"
                value={outputFormat}
                disabled={saving}
                onChange={(e) => setOutputFormat(e.target.value as TtsOutputFormat)}
                className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
              >
                <option value="mp3">MP3</option>
                <option value="wav">WAV</option>
                <option value="opus">Opus</option>
                <option value="aac">AAC</option>
              </select>
            </label>
          </div>
        )}
      </div>

      {validationError && (
        <p role="alert" className="text-[0.6875rem] text-agent-destructive">
          {validationError}
        </p>
      )}

      {testResult && (
        <div
          data-testid="llm-cap-tts-test-result"
          className={`rounded-agent-md border p-2 text-[0.6875rem] ${
            testResult.ok
              ? 'border-emerald-500/30 bg-emerald-500/5 text-agent-foreground'
              : 'border-agent-destructive/40 bg-agent-destructive/5 text-agent-destructive'
          }`}
        >
          {testResult.ok
            ? t('Test succeeded ({seconds}s · {detail})', {
                seconds: (testResult.durationMs / 1000).toFixed(1),
                detail: testResult.sizeBytes
                  ? `${Math.max(1, Math.round(testResult.sizeBytes / 1024))} KB ${testResult.mimeType ?? ''}`.trim()
                  : testResult.protocol,
              })
            : testResult.error}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <button
          type="button"
          data-testid="llm-cap-tts-test"
          disabled={saving || testing || !connectionId || !model.trim()}
          onClick={() => void handleTest()}
          className="inline-flex h-7 items-center gap-1.5 rounded-agent-md border border-agent-border px-2.5 text-xs text-agent-foreground hover:bg-agent-muted disabled:opacity-50"
        >
          {testing && <LuLoaderCircle className="h-3.5 w-3.5 animate-spin" />}
          {testing ? t('Testing speech synthesis…') : t('Test speech synthesis')}
        </button>

        <div className="flex items-center gap-1.5">
          {binding && (
            <button
              type="button"
              data-testid="llm-cap-tts-clear"
              disabled={saving}
              onClick={() => void onSave(undefined)}
              className="h-7 rounded-agent-md px-2 text-xs text-agent-muted-foreground hover:text-agent-destructive"
            >
              {t('Clear')}
            </button>
          )}
          <button
            type="button"
            disabled={saving}
            onClick={onCancel}
            className="h-7 rounded-agent-md border border-agent-border px-2.5 text-xs text-agent-muted-foreground hover:bg-agent-muted"
          >
            {t('Cancel')}
          </button>
          <button
            type="button"
            data-testid="llm-cap-tts-save"
            disabled={saving}
            onClick={() => void handleSave()}
            className="h-7 rounded-agent-md bg-agent-foreground px-3 text-xs font-medium text-agent-canvas hover:opacity-90 disabled:opacity-50"
          >
            {t('Save')}
          </button>
        </div>
      </div>
    </div>
  );
}

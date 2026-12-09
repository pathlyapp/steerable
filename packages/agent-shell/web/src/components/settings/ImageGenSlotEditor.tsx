import { useEffect, useState } from 'react';
import { LuChevronDown, LuChevronRight, LuLoaderCircle, LuPlus, LuRefreshCw } from 'react-icons/lu';
import { t } from '@/i18n';
import {
  getLlmModels,
  testImageGenCapability,
  type GatewayModelEntry,
  type ImageGenAspectRatio,
  type ImageGenCapabilityBinding,
  type ImageGenProtocol,
  type ImageGenQuality,
  type ImageGenTestResult,
  type LlmConnection,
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

export function ImageGenSlotEditor({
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
  binding?: ImageGenCapabilityBinding;
  saving: boolean;
  onSave: (next: ImageGenCapabilityBinding | undefined) => Promise<void>;
  onCancel: () => void;
  onAddNewProvider: () => void;
}) {
  const [enabled, setEnabled] = useState(binding ? binding.enabled : true);
  const [connectionId, setConnectionId] = useState(
    binding?.connectionId ?? connections[0]?.id ?? '',
  );
  const [model, setModel] = useState(binding?.model ?? '');
  const [protocol, setProtocol] = useState<ImageGenProtocol>(binding?.protocol ?? 'auto');
  const [aspectRatio, setAspectRatio] = useState<ImageGenAspectRatio>(
    binding?.defaults?.aspectRatio ?? 'auto',
  );
  const [quality, setQuality] = useState<ImageGenQuality>(
    binding?.defaults?.quality ?? 'auto',
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [models, setModels] = useState<GatewayModelEntry[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ImageGenTestResult | null>(null);
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    setTestResult(null);
    setValidationError('');
  }, [connectionId, model, protocol]);

  const loadModels = async (refresh = false) => {
    if (!connectionId) return;
    setLoadingModels(true);
    try {
      const catalog = await getLlmModels({
        connectionId,
        capability: 'image_gen',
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

  const selectedMeta = models.find((m) => m.id === model);
  const supportsImageOut = Boolean(selectedMeta?.outputModalities?.includes('image'));

  const handleTest = async () => {
    if (!connectionId || !model.trim()) {
      setValidationError(t('Select a provider and model first.'));
      return;
    }
    setValidationError('');
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testImageGenCapability({
        connectionId,
        model: model.trim(),
        protocol,
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        protocol: 'openai-images',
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
    const defaults: ImageGenCapabilityBinding['defaults'] = {};
    if (aspectRatio !== 'auto') defaults.aspectRatio = aspectRatio;
    if (quality !== 'auto') defaults.quality = quality;
    await onSave({
      enabled,
      connectionId,
      model: trimmedModel,
      ...(protocol !== 'auto' ? { protocol } : {}),
      ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
    });
  };

  return (
    <div
      data-testid="llm-cap-imagegen-editor"
      className="mt-2.5 space-y-3 border-t border-agent-border pt-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-agent-foreground">
          <input
            type="checkbox"
            data-testid="llm-cap-imagegen-enabled"
            checked={enabled}
            disabled={saving}
            onChange={(e) => setEnabled(e.target.checked)}
            className="h-3.5 w-3.5 accent-agent-foreground"
          />
          <span>{t('Allow Agent to generate and edit images during chat.')}</span>
        </label>
      </div>

      <div className="space-y-2">
        <div className="space-y-1">
          <span className="block text-[0.6875rem] font-medium text-agent-muted-foreground">
            {t('Provider')}
          </span>
          <div className="flex items-center gap-1.5">
            <select
              data-testid="llm-cap-imagegen-provider"
              value={connectionId}
              disabled={saving}
              onChange={(e) => setConnectionId(e.target.value)}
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
              data-testid="llm-cap-imagegen-new-provider"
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
              list="llm-imagegen-model-list"
              data-testid="llm-cap-imagegen-model"
              value={model}
              disabled={saving}
              placeholder="gpt-image-1"
              onChange={(e) => setModel(e.target.value)}
              className="h-8 min-w-0 flex-1 rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 text-xs text-agent-foreground"
            />
            <datalist id="llm-imagegen-model-list">
              {models.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.outputModalities?.includes('image')
                    ? `${entry.id} (${t('Image output')})`
                    : entry.id}
                </option>
              ))}
            </datalist>
            <button
              type="button"
              data-testid="llm-cap-imagegen-refresh-models"
              disabled={saving || loadingModels || !connectionId}
              onClick={() => void loadModels(true)}
              aria-label={t('Refresh models')}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-agent-md border border-agent-border text-agent-muted-foreground hover:bg-agent-muted disabled:opacity-50"
            >
              <LuRefreshCw className={`h-3.5 w-3.5 ${loadingModels ? 'animate-spin' : ''}`} />
            </button>
          </div>
          {supportsImageOut && (
            <p className="text-[0.6875rem] text-emerald-600 dark:text-emerald-400">
              {t('Image output')}
            </p>
          )}
        </div>
      </div>

      <div>
        <button
          type="button"
          data-testid="llm-cap-imagegen-advanced-toggle"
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
                data-testid="llm-cap-imagegen-protocol"
                value={protocol}
                disabled={saving}
                onChange={(e) => setProtocol(e.target.value as ImageGenProtocol)}
                className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
              >
                <option value="auto">{t('Auto-detect')}</option>
                <option value="openai-images">{t('OpenAI Images API')}</option>
                <option value="gemini-native">{t('Gemini native image')}</option>
                <option value="openai-chat-image">{t('OpenAI Chat multimodal image')}</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span className="text-[0.6875rem] text-agent-muted-foreground">
                {t('Default aspect ratio')}
              </span>
              <select
                data-testid="llm-cap-imagegen-aspect"
                value={aspectRatio}
                disabled={saving}
                onChange={(e) => setAspectRatio(e.target.value as ImageGenAspectRatio)}
                className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
              >
                <option value="auto">{t('Auto')}</option>
                <option value="1:1">1:1</option>
                <option value="16:9">16:9</option>
                <option value="9:16">9:16</option>
                <option value="4:3">4:3</option>
                <option value="3:4">3:4</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span className="text-[0.6875rem] text-agent-muted-foreground">
                {t('Default quality')}
              </span>
              <select
                data-testid="llm-cap-imagegen-quality"
                value={quality}
                disabled={saving}
                onChange={(e) => setQuality(e.target.value as ImageGenQuality)}
                className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
              >
                <option value="auto">{t('Auto')}</option>
                <option value="standard">{t('Standard')}</option>
                <option value="high">{t('High')}</option>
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
          data-testid="llm-cap-imagegen-test-result"
          className={`flex items-center gap-2.5 rounded-agent-md border p-2 text-[0.6875rem] ${
            testResult.ok
              ? 'border-emerald-500/30 bg-emerald-500/5 text-agent-foreground'
              : 'border-agent-destructive/40 bg-agent-destructive/5 text-agent-destructive'
          }`}
        >
          {testResult.ok && testResult.previewDataUrl && (
            <img
              src={testResult.previewDataUrl}
              alt={t('Test image generation')}
              className="h-12 w-12 shrink-0 rounded border border-agent-border object-cover"
            />
          )}
          <div className="min-w-0 flex-1">
            {testResult.ok
              ? t('Test succeeded ({seconds}s · {dimensions})', {
                  seconds: (testResult.durationMs / 1000).toFixed(1),
                  dimensions:
                    testResult.width && testResult.height
                      ? `${testResult.width}×${testResult.height}`
                      : testResult.protocol,
                })
              : testResult.error}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <button
          type="button"
          data-testid="llm-cap-imagegen-test"
          disabled={saving || testing || !connectionId || !model.trim()}
          onClick={() => void handleTest()}
          className="inline-flex h-7 items-center gap-1.5 rounded-agent-md border border-agent-border px-2.5 text-xs text-agent-foreground hover:bg-agent-muted disabled:opacity-50"
        >
          {testing && <LuLoaderCircle className="h-3.5 w-3.5 animate-spin" />}
          {testing ? t('Generating test image…') : t('Test image generation')}
        </button>

        <div className="flex items-center gap-1.5">
          {binding && (
            <button
              type="button"
              data-testid="llm-cap-imagegen-clear"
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
            data-testid="llm-cap-imagegen-save"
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

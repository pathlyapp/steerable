import { useEffect, useState } from 'react';
import {
  LuChevronRight,
  LuEye,
  LuImage,
  LuLayers,
  LuMessageSquare,
  LuMic,
  LuSparkles,
  LuVolume2,
} from 'react-icons/lu';
import { t } from '@/i18n';
import type {
  AsrCapabilityBinding,
  CapabilityKind,
  EmbeddingCapabilityBinding,
  HelperCapabilityBinding,
  ImageGenCapabilityBinding,
  LlmConnection,
  LlmSettingsDocument,
  TtsCapabilityBinding,
  VisionCapabilityBinding,
} from '@/lib/local-api';
import type { VendorOption } from './llm-vendors';
import { ModelCatalogStatusCard } from './ModelCatalogStatusCard';
import {
  CAPABILITY_SLOT_REGISTRY,
  capabilitySlotTitleKey,
  connectionRoleLabels,
} from './capability-slots';
import {
  AsrSlotEditor,
  EmbeddingSlotEditor,
  TtsSlotEditor,
  VisionSlotEditor,
} from './CapabilitySlotEditors';
import { ImageGenSlotEditor } from './ImageGenSlotEditor';
import { ProviderLogo } from './ProviderLogo';

export const KEEP_AVAILABLE = 'Keep at least one connection available in chat.';

function hostLabel(baseUrl?: string): string {
  if (!baseUrl) return '';
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

function vendorName(connection: LlmConnection, vendors: VendorOption[]): string {
  return (
    connection.label ||
    vendors.find((vendor) => vendor.id === connection.vendorId)?.label ||
    connection.vendorId ||
    connection.provider
  );
}

function keyStatus(connection: LlmConnection): string {
  if (connection.provider === 'ollama') return t('No key required');
  if (!connection.apiKey) return t('No API key');
  const key = connection.apiKey;
  if (key.length <= 8) return '••••';
  return `${key.slice(0, 3)}…${key.slice(-4)}`;
}

function roleBadgeText(badge: { kind: CapabilityKind | 'unused'; isDefault?: boolean }): string {
  if (badge.kind === 'chat') {
    return badge.isDefault ? `${t('Chat model')} · ${t('Default')}` : t('Chat model');
  }
  if (badge.kind === 'unused') return t('Unused');
  return t(capabilitySlotTitleKey(badge.kind));
}

function ChatDefaults({
  doc,
  saving,
  onSave,
}: {
  doc: LlmSettingsDocument;
  saving: boolean;
  onSave: (next: LlmSettingsDocument) => Promise<void>;
}) {
  const [prompt, setPrompt] = useState(doc.systemPrompt ?? '');
  const [timeoutText, setTimeoutText] = useState(
    doc.execTimeoutSeconds ? String(doc.execTimeoutSeconds) : '',
  );
  useEffect(() => {
    setPrompt(doc.systemPrompt ?? '');
    setTimeoutText(doc.execTimeoutSeconds ? String(doc.execTimeoutSeconds) : '');
  }, [doc]);

  return (
    <section className="space-y-2 border-t border-agent-border pt-3">
      <h3 className="text-xs font-semibold text-agent-foreground">{t('Chat defaults')}</h3>
      <label className="block space-y-1">
        <span className="text-xs text-agent-muted-foreground">{t('System prompt')}</span>
        <textarea
          value={prompt}
          disabled={saving}
          rows={3}
          onChange={(event) => setPrompt(event.target.value)}
          onBlur={() => {
            const systemPrompt = prompt.trim() || undefined;
            if (systemPrompt === doc.systemPrompt) return;
            void onSave({ ...doc, systemPrompt });
          }}
          className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 py-1 text-xs"
        />
      </label>
      <label className="block space-y-1">
        <span className="text-xs text-agent-muted-foreground">
          {t('Local command timeout (seconds)')}
        </span>
        <input
          type="number"
          value={timeoutText}
          disabled={saving}
          placeholder={t('Blank = default (background 30s / terminal 60s)')}
          onChange={(event) => setTimeoutText(event.target.value)}
          onBlur={() => {
            const parsed = Number(timeoutText);
            const execTimeoutSeconds =
              timeoutText.trim() && Number.isFinite(parsed) && parsed > 0
                ? Math.floor(parsed)
                : undefined;
            if (execTimeoutSeconds === doc.execTimeoutSeconds) return;
            void onSave({ ...doc, execTimeoutSeconds });
          }}
          className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs"
        />
      </label>
    </section>
  );
}

/**
 * Settings home (Phase 30 Plan A):
 * 1. Providers — credentials & endpoints with role badges
 * 2. Capabilities & default models — Chat, Image generation, Helper model (O(1) extensible)
 * 3. Chat defaults — system prompt & local command timeout
 * 4. Model capability catalog — Phase 29 status & update controls
 */
export function LlmConnectionList({
  doc,
  vendors,
  saving,
  initialExpandedSlot = null,
  onNavigate,
  onAddProviderForCapability,
  onSave,
}: {
  doc: LlmSettingsDocument;
  vendors: VendorOption[];
  saving: boolean;
  initialExpandedSlot?: CapabilityKind | null;
  onNavigate: (route: string | null) => void;
  onAddProviderForCapability?: (capability: CapabilityKind) => void;
  onSave: (next: LlmSettingsDocument) => Promise<void>;
}) {
  const [expandedSlot, setExpandedSlot] = useState<CapabilityKind | null>(() => {
    if (initialExpandedSlot) return initialExpandedSlot;
    if (typeof window !== 'undefined') {
      if (window.location.hash === '#capability-image-gen') return 'image_gen';
      if (window.location.hash === '#capability-vision') return 'vision';
      if (window.location.hash === '#capability-chat') return 'chat';
      if (window.location.hash === '#capability-helper') return 'helper';
      if (window.location.hash === '#capability-embedding') return 'embedding';
      if (window.location.hash === '#capability-asr') return 'asr';
      if (window.location.hash === '#capability-tts') return 'tts';
    }
    return null;
  });

  useEffect(() => {
    if (initialExpandedSlot) {
      setExpandedSlot(initialExpandedSlot);
    }
  }, [initialExpandedSlot]);

  // Helper slot draft state
  const currentHelper: HelperCapabilityBinding = doc.capabilities?.helper ?? {
    mode: 'follow_chat',
  };
  const [helperMode, setHelperMode] = useState<'follow_chat' | 'custom'>(currentHelper.mode);
  const [helperConnId, setHelperConnId] = useState(
    currentHelper.connectionId ?? doc.connections[0]?.id ?? '',
  );
  const [helperModel, setHelperModel] = useState(
    currentHelper.model ??
      doc.connections.find((c) => c.id === currentHelper.connectionId)?.model ??
      '',
  );

  useEffect(() => {
    const nextHelper = doc.capabilities?.helper ?? { mode: 'follow_chat' as const };
    setHelperMode(nextHelper.mode);
    setHelperConnId(nextHelper.connectionId ?? doc.connections[0]?.id ?? '');
    setHelperModel(
      nextHelper.model ??
        doc.connections.find((c) => c.id === nextHelper.connectionId)?.model ??
        '',
    );
  }, [doc]);

  const enabledChatConnections = doc.connections.filter((connection) => connection.enabled);
  const enabledCount = enabledChatConnections.length;
  const defaultConnection =
    doc.connections.find((c) => c.id === doc.defaultConnectionId) ?? doc.connections[0];

  const imageGenBinding = doc.capabilities?.imageGen;
  const imageGenConn = imageGenBinding
    ? doc.connections.find((c) => c.id === imageGenBinding.connectionId)
    : undefined;

  const visionBinding = doc.capabilities?.vision;
  const visionConn =
    visionBinding && (visionBinding.mode ?? 'follow_chat') === 'custom' && visionBinding.connectionId
      ? doc.connections.find((c) => c.id === visionBinding.connectionId)
      : undefined;

  const embeddingBinding = doc.capabilities?.embedding;
  const embeddingConn = embeddingBinding
    ? doc.connections.find((c) => c.id === embeddingBinding.connectionId)
    : undefined;

  const asrBinding = doc.capabilities?.asr;
  const asrConn = asrBinding
    ? doc.connections.find((c) => c.id === asrBinding.connectionId)
    : undefined;

  const ttsBinding = doc.capabilities?.tts;
  const ttsConn = ttsBinding
    ? doc.connections.find((c) => c.id === ttsBinding.connectionId)
    : undefined;

  const helperConn =
    currentHelper.mode === 'custom' && currentHelper.connectionId
      ? doc.connections.find((c) => c.id === currentHelper.connectionId)
      : undefined;

  const saveCapabilityKey = async <K extends keyof NonNullable<LlmSettingsDocument['capabilities']>>(
    key: K,
    nextBinding: NonNullable<LlmSettingsDocument['capabilities']>[K] | undefined,
  ) => {
    const nextCaps = { ...(doc.capabilities ?? {}) };
    if (nextBinding) {
      nextCaps[key] = nextBinding;
    } else {
      delete nextCaps[key];
    }
    await onSave({
      ...doc,
      capabilities: Object.keys(nextCaps).length > 0 ? nextCaps : undefined,
    });
    setExpandedSlot(null);
  };

  const saveImageGenBinding = (nextBinding: ImageGenCapabilityBinding | undefined) =>
    saveCapabilityKey('imageGen', nextBinding);
  const saveVisionBinding = (nextBinding: VisionCapabilityBinding | undefined) =>
    saveCapabilityKey('vision', nextBinding);
  const saveEmbeddingBinding = (nextBinding: EmbeddingCapabilityBinding | undefined) =>
    saveCapabilityKey('embedding', nextBinding);
  const saveAsrBinding = (nextBinding: AsrCapabilityBinding | undefined) =>
    saveCapabilityKey('asr', nextBinding);
  const saveTtsBinding = (nextBinding: TtsCapabilityBinding | undefined) =>
    saveCapabilityKey('tts', nextBinding);

  const saveHelperBinding = async () => {
    const nextCaps = { ...(doc.capabilities ?? {}) };
    if (helperMode === 'follow_chat' || !helperConnId) {
      nextCaps.helper = { mode: 'follow_chat' };
    } else {
      const target = doc.connections.find((c) => c.id === helperConnId);
      nextCaps.helper = {
        mode: 'custom',
        connectionId: helperConnId,
        model: helperModel.trim() || target?.model || '',
      };
    }
    await onSave({
      ...doc,
      capabilities: nextCaps,
    });
    setExpandedSlot(null);
  };

  const toggleSlot = (kind: CapabilityKind) => {
    setExpandedSlot((prev) => (prev === kind ? null : kind));
  };

  return (
    <div className="space-y-4">
      {/* Stage 1: Providers */}
      <section data-testid="llm-providers-section" className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-agent-foreground">{t('Providers')}</h3>
          <button
            type="button"
            data-testid="llm-add-provider"
            onClick={() => onNavigate('catalog')}
            className="rounded-agent-md border border-agent-border px-2 py-1 text-xs text-agent-foreground hover:bg-agent-muted"
          >
            {t('Add provider')}
          </button>
        </div>
        <ul className="space-y-1.5">
          {doc.connections.map((connection) => {
            const badges = connectionRoleLabels(doc, connection);
            return (
              <li
                key={connection.id}
                className="rounded-agent-md border border-agent-border bg-agent-canvas transition-colors hover:bg-agent-muted/40"
              >
                <button
                  type="button"
                  data-testid="llm-connection-row"
                  onClick={() => onNavigate(connection.id)}
                  className="flex w-full items-center justify-between gap-2.5 p-2.5 text-left"
                >
                  <ProviderLogo
                    vendorId={connection.vendorId || connection.provider}
                    label={vendorName(connection, vendors)}
                    size={18}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-agent-foreground">
                        {vendorName(connection, vendors)}
                      </span>
                      {badges.map((badge, idx) => (
                        <span
                          key={`${badge.kind}-${idx}`}
                          className={`rounded px-1.5 py-0.5 text-[0.625rem] ${
                            badge.kind === 'unused'
                              ? 'bg-agent-muted/60 text-agent-muted-foreground'
                              : badge.isDefault
                                ? 'bg-agent-foreground/10 font-medium text-agent-foreground'
                                : 'bg-agent-muted text-agent-muted-foreground'
                          }`}
                        >
                          {roleBadgeText(badge)}
                        </span>
                      ))}
                    </span>
                    <span className="mt-0.5 block truncate text-[0.6875rem] text-agent-muted-foreground">
                      {[hostLabel(connection.baseUrl), keyStatus(connection)]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-0.5 text-[0.6875rem] text-agent-muted-foreground">
                    {t('Manage')}
                    <LuChevronRight className="h-3.5 w-3.5" />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </section>

      {/* Stage 2: Capabilities & default models */}
      <section
        data-testid="llm-capabilities-section"
        className="space-y-2 border-t border-agent-border pt-3"
      >
        <h3 className="text-xs font-semibold text-agent-foreground">
          {t('Capabilities & default models')}
        </h3>
        <div className="space-y-2">
          {CAPABILITY_SLOT_REGISTRY.map((slot) => {
            const isOpen = expandedSlot === slot.kind;
            if (slot.kind === 'chat') {
              const chatNames = enabledChatConnections
                .map((c) => vendorName(c, vendors))
                .join('、');
              return (
                <div
                  key={slot.kind}
                  id="capability-chat"
                  data-testid="llm-cap-slot-chat"
                  className="rounded-agent-md border border-agent-border bg-agent-canvas p-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-agent-foreground">
                        <LuMessageSquare className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
                        <span>{t(slot.titleKey)}</span>
                      </div>
                      <p className="mt-0.5 truncate text-[0.6875rem] text-agent-foreground">
                        {defaultConnection
                          ? `${vendorName(defaultConnection, vendors)} · ${defaultConnection.model}`
                          : t('Not configured')}
                      </p>
                      {chatNames && (
                        <p className="mt-0.5 truncate text-[0.6875rem] text-agent-muted-foreground">
                          {t('Available in chat: {names}', { names: chatNames })}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      data-testid="llm-cap-chat-toggle"
                      onClick={() => toggleSlot('chat')}
                      className="h-7 shrink-0 rounded-agent-md border border-agent-border px-2 text-xs text-agent-foreground hover:bg-agent-muted"
                    >
                      {isOpen ? t('Done') : t('Change')}
                    </button>
                  </div>

                  {isOpen && (
                    <div className="mt-2.5 space-y-2.5 border-t border-agent-border pt-2.5">
                      <label className="block space-y-1">
                        <span className="text-[0.6875rem] font-medium text-agent-muted-foreground">
                          {t('Default')}
                        </span>
                        <select
                          data-testid="llm-cap-chat-default-select"
                          value={doc.defaultConnectionId}
                          disabled={saving}
                          onChange={(e) => {
                            const nextId = e.target.value;
                            void onSave({
                              ...doc,
                              defaultConnectionId: nextId,
                              connections: doc.connections.map((item) =>
                                item.id === nextId ? { ...item, enabled: true } : item,
                              ),
                            });
                          }}
                          className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
                        >
                          {doc.connections.map((conn) => (
                            <option key={conn.id} value={conn.id}>
                              {`${vendorName(conn, vendors)} · ${conn.model}`}
                            </option>
                          ))}
                        </select>
                      </label>

                      <div className="space-y-1">
                        <span className="block text-[0.6875rem] font-medium text-agent-muted-foreground">
                          {t('Show in chat model picker')}
                        </span>
                        <div className="space-y-1">
                          {doc.connections.map((conn) => {
                            const lockedOn = conn.enabled && enabledCount === 1;
                            return (
                              <label
                                key={conn.id}
                                className="flex items-center justify-between gap-2 rounded px-1.5 py-1 text-xs hover:bg-agent-muted/40"
                              >
                                <span className="truncate text-agent-foreground">
                                  {vendorName(conn, vendors)}
                                </span>
                                <input
                                  type="checkbox"
                                  aria-label={`${t('Show in chat')}: ${vendorName(conn, vendors)}`}
                                  checked={conn.enabled}
                                  disabled={saving || lockedOn}
                                  onChange={() => {
                                    if (lockedOn) return;
                                    const nextConnections = doc.connections.map((item) =>
                                      item.id === conn.id
                                        ? { ...item, enabled: !item.enabled }
                                        : item,
                                    );
                                    const nextDefault =
                                      conn.id === doc.defaultConnectionId && conn.enabled
                                        ? nextConnections.find((item) => item.enabled)?.id ??
                                          doc.defaultConnectionId
                                        : doc.defaultConnectionId;
                                    void onSave({
                                      ...doc,
                                      defaultConnectionId: nextDefault,
                                      connections: nextConnections,
                                    });
                                  }}
                                  className="h-3.5 w-3.5 accent-agent-foreground"
                                />
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            }

            if (slot.kind === 'image_gen') {
              const summaryText =
                imageGenBinding && imageGenConn
                  ? [
                      vendorName(imageGenConn, vendors),
                      imageGenBinding.model,
                      imageGenBinding.defaults?.aspectRatio &&
                      imageGenBinding.defaults.aspectRatio !== 'auto'
                        ? imageGenBinding.defaults.aspectRatio
                        : null,
                      !imageGenBinding.enabled ? t('Off') : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : t('Not configured');

              return (
                <div
                  key={slot.kind}
                  id="capability-image-gen"
                  data-testid="llm-cap-slot-image-gen"
                  className="rounded-agent-md border border-agent-border bg-agent-canvas p-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-agent-foreground">
                        <LuImage className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
                        <span>{t(slot.titleKey)}</span>
                      </div>
                      <p
                        className={`mt-0.5 truncate text-[0.6875rem] ${
                          imageGenBinding && imageGenConn
                            ? 'text-agent-foreground'
                            : 'text-agent-muted-foreground'
                        }`}
                      >
                        {summaryText}
                      </p>
                      <p className="mt-0.5 text-[0.6875rem] text-agent-muted-foreground">
                        {t(slot.subtitleKey)}
                      </p>
                    </div>
                    <button
                      type="button"
                      data-testid="llm-cap-imagegen-toggle"
                      onClick={() => toggleSlot('image_gen')}
                      className="h-7 shrink-0 rounded-agent-md border border-agent-border px-2 text-xs text-agent-foreground hover:bg-agent-muted"
                    >
                      {isOpen ? t('Close') : imageGenBinding ? t('Change') : t('Configure')}
                    </button>
                  </div>

                  {isOpen && (
                    <ImageGenSlotEditor
                      connections={doc.connections}
                      vendors={vendors}
                      binding={imageGenBinding}
                      saving={saving}
                      onSave={saveImageGenBinding}
                      onCancel={() => setExpandedSlot(null)}
                      onAddNewProvider={() => {
                        if (onAddProviderForCapability) {
                          onAddProviderForCapability('image_gen');
                        } else {
                          onNavigate('catalog');
                        }
                      }}
                    />
                  )}
                </div>
              );
            }

            if (slot.kind === 'helper') {
              const helperSummary =
                currentHelper.mode === 'custom' && helperConn
                  ? `${vendorName(helperConn, vendors)} · ${currentHelper.model || helperConn.model}`
                  : t('Follow chat model');
              return (
                <div
                  key={slot.kind}
                  id="capability-helper"
                  data-testid="llm-cap-slot-helper"
                  className="rounded-agent-md border border-agent-border bg-agent-canvas p-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-agent-foreground">
                        <LuSparkles className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
                        <span>{t(slot.titleKey)}</span>
                      </div>
                      <p className="mt-0.5 truncate text-[0.6875rem] text-agent-foreground">
                        {helperSummary}
                      </p>
                      <p className="mt-0.5 text-[0.6875rem] text-agent-muted-foreground">
                        {t(slot.subtitleKey)}
                      </p>
                    </div>
                    <button
                      type="button"
                      data-testid="llm-cap-helper-toggle"
                      onClick={() => toggleSlot('helper')}
                      className="h-7 shrink-0 rounded-agent-md border border-agent-border px-2 text-xs text-agent-foreground hover:bg-agent-muted"
                    >
                      {isOpen ? t('Close') : t('Configure')}
                    </button>
                  </div>

                  {isOpen && (
                    <div className="mt-2.5 space-y-2.5 border-t border-agent-border pt-2.5">
                      <div className="flex items-center gap-3 text-xs">
                        <label className="inline-flex cursor-pointer items-center gap-1.5">
                          <input
                            type="radio"
                            name="helper-mode"
                            checked={helperMode === 'follow_chat'}
                            onChange={() => setHelperMode('follow_chat')}
                            className="accent-agent-foreground"
                          />
                          <span>{t('Follow chat model')}</span>
                        </label>
                        <label className="inline-flex cursor-pointer items-center gap-1.5">
                          <input
                            type="radio"
                            name="helper-mode"
                            checked={helperMode === 'custom'}
                            onChange={() => setHelperMode('custom')}
                            className="accent-agent-foreground"
                          />
                          <span>{t('Specify model')}</span>
                        </label>
                      </div>

                      {helperMode === 'custom' && (
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <select
                            data-testid="llm-cap-helper-provider"
                            value={helperConnId}
                            disabled={saving}
                            onChange={(e) => {
                              const nextId = e.target.value;
                              setHelperConnId(nextId);
                              const target = doc.connections.find((c) => c.id === nextId);
                              if (target) setHelperModel(target.model);
                            }}
                            className="h-8 rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
                          >
                            {doc.connections.map((conn) => (
                              <option key={conn.id} value={conn.id}>
                                {vendorName(conn, vendors)}
                              </option>
                            ))}
                          </select>
                          <input
                            type="text"
                            data-testid="llm-cap-helper-model"
                            value={helperModel}
                            disabled={saving}
                            onChange={(e) => setHelperModel(e.target.value)}
                            className="h-8 rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
                          />
                        </div>
                      )}

                      <div className="flex justify-end gap-1.5">
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => setExpandedSlot(null)}
                          className="h-7 rounded-agent-md border border-agent-border px-2.5 text-xs text-agent-muted-foreground hover:bg-agent-muted"
                        >
                          {t('Cancel')}
                        </button>
                        <button
                          type="button"
                          data-testid="llm-cap-helper-save"
                          disabled={saving}
                          onClick={() => void saveHelperBinding()}
                          className="h-7 rounded-agent-md bg-agent-foreground px-3 text-xs font-medium text-agent-canvas hover:opacity-90 disabled:opacity-50"
                        >
                          {t('Save')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            }

            if (slot.kind === 'vision') {
              const isCustom = (visionBinding?.mode ?? 'follow_chat') === 'custom';
              const summaryText = !visionBinding
                ? t('Not configured')
                : isCustom && visionConn
                  ? [
                      vendorName(visionConn, vendors),
                      visionBinding.model || visionConn.model,
                      !visionBinding.enabled ? t('Off') : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : [t('Follow chat model'), !visionBinding.enabled ? t('Off') : null]
                      .filter(Boolean)
                      .join(' · ');

              return (
                <div
                  key={slot.kind}
                  id="capability-vision"
                  data-testid="llm-cap-slot-vision"
                  className="rounded-agent-md border border-agent-border bg-agent-canvas p-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-agent-foreground">
                        <LuEye className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
                        <span>{t(slot.titleKey)}</span>
                      </div>
                      <p
                        className={`mt-0.5 truncate text-[0.6875rem] ${
                          visionBinding ? 'text-agent-foreground' : 'text-agent-muted-foreground'
                        }`}
                      >
                        {summaryText}
                      </p>
                      <p className="mt-0.5 text-[0.6875rem] text-agent-muted-foreground">
                        {t(slot.subtitleKey)}
                      </p>
                    </div>
                    <button
                      type="button"
                      data-testid="llm-cap-vision-toggle"
                      onClick={() => toggleSlot('vision')}
                      className="h-7 shrink-0 rounded-agent-md border border-agent-border px-2 text-xs text-agent-foreground hover:bg-agent-muted"
                    >
                      {isOpen ? t('Close') : visionBinding ? t('Change') : t('Configure')}
                    </button>
                  </div>

                  {isOpen && (
                    <VisionSlotEditor
                      connections={doc.connections}
                      defaultConnectionId={doc.defaultConnectionId}
                      vendors={vendors}
                      binding={visionBinding}
                      saving={saving}
                      onSave={saveVisionBinding}
                      onCancel={() => setExpandedSlot(null)}
                      onAddNewProvider={() => {
                        if (onAddProviderForCapability) {
                          onAddProviderForCapability('vision');
                        } else {
                          onNavigate('catalog');
                        }
                      }}
                    />
                  )}
                </div>
              );
            }

            if (slot.kind === 'embedding') {
              const summaryText =
                embeddingBinding && embeddingConn
                  ? [
                      vendorName(embeddingConn, vendors),
                      embeddingBinding.model,
                      embeddingBinding.dimensions ? `${embeddingBinding.dimensions}d` : null,
                      !embeddingBinding.enabled ? t('Off') : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : t('Not configured');

              return (
                <div
                  key={slot.kind}
                  id="capability-embedding"
                  data-testid="llm-cap-slot-embedding"
                  className="rounded-agent-md border border-agent-border bg-agent-canvas p-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-agent-foreground">
                        <LuLayers className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
                        <span>{t(slot.titleKey)}</span>
                      </div>
                      <p
                        className={`mt-0.5 truncate text-[0.6875rem] ${
                          embeddingBinding && embeddingConn
                            ? 'text-agent-foreground'
                            : 'text-agent-muted-foreground'
                        }`}
                      >
                        {summaryText}
                      </p>
                      <p className="mt-0.5 text-[0.6875rem] text-agent-muted-foreground">
                        {t(slot.subtitleKey)}
                      </p>
                    </div>
                    <button
                      type="button"
                      data-testid="llm-cap-embedding-toggle"
                      onClick={() => toggleSlot('embedding')}
                      className="h-7 shrink-0 rounded-agent-md border border-agent-border px-2 text-xs text-agent-foreground hover:bg-agent-muted"
                    >
                      {isOpen ? t('Close') : embeddingBinding ? t('Change') : t('Configure')}
                    </button>
                  </div>

                  {isOpen && (
                    <EmbeddingSlotEditor
                      connections={doc.connections}
                      vendors={vendors}
                      binding={embeddingBinding}
                      saving={saving}
                      onSave={saveEmbeddingBinding}
                      onCancel={() => setExpandedSlot(null)}
                      onAddNewProvider={() => {
                        if (onAddProviderForCapability) {
                          onAddProviderForCapability('embedding');
                        } else {
                          onNavigate('catalog');
                        }
                      }}
                    />
                  )}
                </div>
              );
            }

            if (slot.kind === 'asr') {
              const summaryText =
                asrBinding && asrConn
                  ? [
                      vendorName(asrConn, vendors),
                      asrBinding.model,
                      asrBinding.language ? asrBinding.language : null,
                      !asrBinding.enabled ? t('Off') : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : t('Not configured');

              return (
                <div
                  key={slot.kind}
                  id="capability-asr"
                  data-testid="llm-cap-slot-asr"
                  className="rounded-agent-md border border-agent-border bg-agent-canvas p-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-agent-foreground">
                        <LuMic className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
                        <span>{t(slot.titleKey)}</span>
                      </div>
                      <p
                        className={`mt-0.5 truncate text-[0.6875rem] ${
                          asrBinding && asrConn
                            ? 'text-agent-foreground'
                            : 'text-agent-muted-foreground'
                        }`}
                      >
                        {summaryText}
                      </p>
                      <p className="mt-0.5 text-[0.6875rem] text-agent-muted-foreground">
                        {t(slot.subtitleKey)}
                      </p>
                    </div>
                    <button
                      type="button"
                      data-testid="llm-cap-asr-toggle"
                      onClick={() => toggleSlot('asr')}
                      className="h-7 shrink-0 rounded-agent-md border border-agent-border px-2 text-xs text-agent-foreground hover:bg-agent-muted"
                    >
                      {isOpen ? t('Close') : asrBinding ? t('Change') : t('Configure')}
                    </button>
                  </div>

                  {isOpen && (
                    <AsrSlotEditor
                      connections={doc.connections}
                      vendors={vendors}
                      binding={asrBinding}
                      saving={saving}
                      onSave={saveAsrBinding}
                      onCancel={() => setExpandedSlot(null)}
                      onAddNewProvider={() => {
                        if (onAddProviderForCapability) {
                          onAddProviderForCapability('asr');
                        } else {
                          onNavigate('catalog');
                        }
                      }}
                    />
                  )}
                </div>
              );
            }

            if (slot.kind === 'tts') {
              const summaryText =
                ttsBinding && ttsConn
                  ? [
                      vendorName(ttsConn, vendors),
                      ttsBinding.model,
                      ttsBinding.voice ? ttsBinding.voice : null,
                      ttsBinding.outputFormat ? ttsBinding.outputFormat.toUpperCase() : null,
                      !ttsBinding.enabled ? t('Off') : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : t('Not configured');

              return (
                <div
                  key={slot.kind}
                  id="capability-tts"
                  data-testid="llm-cap-slot-tts"
                  className="rounded-agent-md border border-agent-border bg-agent-canvas p-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-agent-foreground">
                        <LuVolume2 className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
                        <span>{t(slot.titleKey)}</span>
                      </div>
                      <p
                        className={`mt-0.5 truncate text-[0.6875rem] ${
                          ttsBinding && ttsConn
                            ? 'text-agent-foreground'
                            : 'text-agent-muted-foreground'
                        }`}
                      >
                        {summaryText}
                      </p>
                      <p className="mt-0.5 text-[0.6875rem] text-agent-muted-foreground">
                        {t(slot.subtitleKey)}
                      </p>
                    </div>
                    <button
                      type="button"
                      data-testid="llm-cap-tts-toggle"
                      onClick={() => toggleSlot('tts')}
                      className="h-7 shrink-0 rounded-agent-md border border-agent-border px-2 text-xs text-agent-foreground hover:bg-agent-muted"
                    >
                      {isOpen ? t('Close') : ttsBinding ? t('Change') : t('Configure')}
                    </button>
                  </div>

                  {isOpen && (
                    <TtsSlotEditor
                      connections={doc.connections}
                      vendors={vendors}
                      binding={ttsBinding}
                      saving={saving}
                      onSave={saveTtsBinding}
                      onCancel={() => setExpandedSlot(null)}
                      onAddNewProvider={() => {
                        if (onAddProviderForCapability) {
                          onAddProviderForCapability('tts');
                        } else {
                          onNavigate('catalog');
                        }
                      }}
                    />
                  )}
                </div>
              );
            }

            return null;
          })}
        </div>
      </section>

      {/* Stage 3: Chat defaults */}
      <ChatDefaults doc={doc} saving={saving} onSave={onSave} />

      {/* Stage 4: Model capability catalog (Phase 29) */}
      <ModelCatalogStatusCard />
    </div>
  );
}

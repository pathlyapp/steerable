import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import {
  getCatalogProviders,
  getLlmSettingsDocument,
  setLlmSettingsDocument,
  type CapabilityKind,
  type LlmConnection,
  type LlmSettingsDocument,
} from '@/lib/local-api';
import { hasHostBridge } from '@/lib/host-bridge';
import { t } from '@/i18n';
import { FALLBACK_VENDORS, defaultModelForVendor, llmProviderFromWireKind, mergeVendorOptions, type VendorOption } from './llm-vendors';
import { LlmConnectionDetail } from './LlmConnectionDetail';
import { LlmConnectionList, KEEP_AVAILABLE } from './LlmConnectionList';
import { LlmProviderDirectory } from './LlmProviderDirectory';
import {
  capabilitySlotTitleKey,
  findClientCapabilityReferences,
  removeConnectionWithClientCleanup,
} from './capability-slots';

export interface LlmSettingsPanelHandle {
  save: () => Promise<void>;
  focusApiKey: () => boolean;
}

export interface LlmSaveUi {
  saving: boolean;
  savedOk: boolean;
  loading: boolean;
  detail: boolean;
}

interface PanelProps {
  onSaved?: (document: LlmSettingsDocument) => void;
  onSaveUiChange?: (ui: LlmSaveUi) => void;
  showFooterSave?: boolean;
  collapseAdvanced?: boolean;
  /** Settings page controls navigation through its URL; modal navigation stays local. */
  connectionRoute?: string | null;
  onNavigate?: (route: string | null) => void;
  initialConnectionId?: string;
  openDefaultDetail?: boolean;
  focusKey?: boolean;
}

function draftConnection(vendor: VendorOption): LlmConnection {
  return {
    id: `llmconn_${crypto.randomUUID()}`, enabled: true, vendorId: vendor.id,
    provider: llmProviderFromWireKind(vendor.wireKind),
    baseUrl: vendor.apiBaseUrl ?? '', model: defaultModelForVendor(vendor),
  };
}

/** Shared settings page and modal navigation. Writes replace the whole document. */
export const LlmSettingsPanel = forwardRef<LlmSettingsPanelHandle, PanelProps>(function LlmSettingsPanel({
  onSaved, onSaveUiChange, showFooterSave = true, collapseAdvanced = false,
  connectionRoute, onNavigate, initialConnectionId, openDefaultDetail, focusKey = false,
}, ref) {
  const [doc, setDoc] = useState<LlmSettingsDocument | null>(null);
  const [vendors, setVendors] = useState(() => mergeVendorOptions(FALLBACK_VENDORS));
  const [localRoute, setLocalRoute] = useState<string | null>(initialConnectionId ?? (openDefaultDetail ? 'default' : null));
  const route = connectionRoute === undefined ? localRoute : connectionRoute;
  const [draft, setDraft] = useState<LlmConnection | null>(null);
  const [returnToCapability, setReturnToCapability] = useState<CapabilityKind | null>(null);
  const [expandedSlot, setExpandedSlot] = useState<CapabilityKind | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedOk, setSavedOk] = useState(false);
  const writing = useRef(false);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const detailRef = useRef<LlmSettingsPanelHandle>(null);

  useEffect(() => {
    if (!hasHostBridge()) { setError(t('Open this in the desktop app')); return; }
    let active = true;
    Promise.all([
      getLlmSettingsDocument(),
      getCatalogProviders().then(({ providers }) => providers.length ? providers : FALLBACK_VENDORS).catch(() => FALLBACK_VENDORS),
    ]).then(([document, catalog]) => {
      if (active) { setDoc(document); setVendors(mergeVendorOptions(catalog)); }
    }).catch((e) => { if (active) setError(e instanceof Error ? e.message : String(e)); });
    return () => { active = false; };
  }, []);

  const connection = useMemo(() => {
    if (!doc || !route || route === 'catalog') return undefined;
    if (route === 'new') return draft ?? undefined;
    return doc.connections.find(c => c.id === (route === 'default' ? doc.defaultConnectionId : route));
  }, [doc, route, draft]);

  useEffect(() => {
    if (doc && !connection && route !== 'catalog') setReady(true);
  }, [doc, connection, route]);

  useImperativeHandle(ref, () => ({
    save: async () => { await detailRef.current?.save(); },
    focusApiKey: () => detailRef.current?.focusApiKey() ?? false,
  }), []);

  useEffect(() => {
    onSaveUiChange?.({ saving, savedOk, loading: !ready, detail: Boolean(connection) });
  }, [onSaveUiChange, saving, savedOk, ready, connection]);

  function navigate(next: string | null) {
    setError('');
    setReady(false);
    if (onNavigate) onNavigate(next);
    else setLocalRoute(next);
  }

  async function persist(next: LlmSettingsDocument, back = false) {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    setError('');
    try {
      const saved = await setLlmSettingsDocument(next);
      setDoc(saved);
      setSavedOk(true);
      window.setTimeout(() => setSavedOk(false), 1600);
      if (back) navigate(null);
      onSaved?.(saved);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  return <div className="space-y-3">
    {error && <p role="alert" className="text-xs text-agent-destructive">{error}</p>}
    {!doc ? (!error && <p className="text-xs">{t('Loading current settings...')}</p>) : <>
      {(connection || route === 'catalog') && <button type="button" disabled={saving} onClick={() => navigate(null)}
        className="text-xs font-medium text-agent-muted-foreground hover:underline">{t('Back')}</button>}
      {connection ? <fieldset disabled={saving} className="min-w-0 space-y-4">
        <LlmConnectionDetail key={connection.id} ref={detailRef} connection={connection} vendors={vendors}
          systemPrompt={doc.systemPrompt} execTimeoutSeconds={doc.execTimeoutSeconds}
          lockChatEnabled={
            connection.enabled &&
            doc.connections.filter((c) => c.enabled).length === 1 &&
            route !== 'new'
          }
          focusKey={focusKey} showFooterSave={showFooterSave} collapseAdvanced={collapseAdvanced}
          saving={saving} onReadyChange={setReady} onSave={(savedConn, globals) => {
            const nextConnections = route === 'new'
              ? [...doc.connections, savedConn]
              : doc.connections.map(c => c.id === savedConn.id ? savedConn : c);
            const nextCaps = { ...(doc.capabilities ?? {}) };
            const returningCap = route === 'new' ? returnToCapability : null;
            if (returningCap === 'image_gen') {
              nextCaps.imageGen = {
                enabled: true,
                connectionId: savedConn.id,
                model: savedConn.model,
              };
            } else if (returningCap === 'vision') {
              nextCaps.vision = {
                enabled: true,
                mode: 'custom',
                connectionId: savedConn.id,
                model: savedConn.model,
              };
            } else if (returningCap === 'embedding') {
              nextCaps.embedding = {
                enabled: true,
                connectionId: savedConn.id,
                model: savedConn.model,
              };
            } else if (returningCap === 'asr') {
              nextCaps.asr = {
                enabled: true,
                connectionId: savedConn.id,
                model: savedConn.model,
              };
            } else if (returningCap === 'tts') {
              nextCaps.tts = {
                enabled: true,
                connectionId: savedConn.id,
                model: savedConn.model,
              };
            }
            const nextDoc: LlmSettingsDocument = {
              ...doc,
              ...globals,
              connections: nextConnections,
              ...(Object.keys(nextCaps).length > 0 ? { capabilities: nextCaps } : {}),
            };
            if (returningCap) {
              setReturnToCapability(null);
              setExpandedSlot(returningCap);
            }
            return persist(nextDoc, Boolean(returningCap));
          }} />
        {route !== 'new' && (() => {
          const enabledChatCount = doc.connections.filter((c) => c.enabled).length;
          const deleteLocked = connection.enabled && enabledChatCount === 1;
          return (
            <div className="border-t border-agent-border pt-3">
              <button
                type="button"
                className="text-xs text-agent-destructive disabled:opacity-50"
                disabled={deleteLocked}
                onClick={() => {
                  const refs = findClientCapabilityReferences(doc, connection.id).filter(
                    (kind) => kind !== 'chat',
                  );
                  if (refs.length > 0) {
                    const labels = refs
                      .map((kind) => t(capabilitySlotTitleKey(kind)))
                      .join(', ');
                    if (
                      typeof window.confirm === 'function' &&
                      !window.confirm(
                        t('Deleting this provider will unbind: {capabilities}. Continue?', {
                          capabilities: labels,
                        }),
                      )
                    ) {
                      return;
                    }
                  }
                  void persist(removeConnectionWithClientCleanup(doc, connection.id), true);
                }}
              >
                {t('Delete connection')}
              </button>
              {deleteLocked && (
                <p className="mt-1 text-xs text-agent-muted-foreground">{t(KEEP_AVAILABLE)}</p>
              )}
            </div>
          );
        })()}
      </fieldset> : route === 'catalog' ?
        <LlmProviderDirectory
          vendors={vendors}
          onSelect={vendor => {
            const created = draftConnection(vendor);
            if (returnToCapability && returnToCapability !== 'chat') {
              created.enabled = false;
            }
            setDraft(created);
            navigate('new');
          }}
        /> :
        <LlmConnectionList
          doc={doc}
          vendors={vendors}
          saving={saving}
          initialExpandedSlot={expandedSlot}
          onNavigate={(next) => {
            setReturnToCapability(null);
            navigate(next);
          }}
          onAddProviderForCapability={(cap) => {
            setReturnToCapability(cap);
            navigate('catalog');
          }}
          onSave={persist}
        />}
    </>}
  </div>;
});

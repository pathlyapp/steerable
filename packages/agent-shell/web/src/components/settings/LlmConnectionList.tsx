import { useEffect, useState } from 'react';
import { t } from '@/i18n';
import type { LlmConnection, LlmSettingsDocument } from '@/lib/local-api';
import type { VendorOption } from './llm-vendors';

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
  return connection.label
    || vendors.find((vendor) => vendor.id === connection.vendorId)?.label
    || connection.vendorId
    || connection.provider;
}

function keyStatus(connection: LlmConnection): string {
  if (connection.provider === 'ollama') return t('No key required');
  if (!connection.apiKey) return t('No API key');
  const key = connection.apiKey;
  if (key.length <= 8) return '••••';
  return `${key.slice(0, 3)}…${key.slice(-4)}`;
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
        <span className="text-xs text-agent-muted-foreground">{t('Local command timeout (seconds)')}</span>
        <input
          type="number"
          value={timeoutText}
          disabled={saving}
          placeholder={t('Blank = default (background 30s / terminal 60s)')}
          onChange={(event) => setTimeoutText(event.target.value)}
          onBlur={() => {
            const parsed = Number(timeoutText);
            const execTimeoutSeconds = timeoutText.trim() && Number.isFinite(parsed) && parsed > 0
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

/** Settings home: one row per saved connection. Toggle controls the chat picker, not which model a turn calls. */
export function LlmConnectionList({
  doc,
  vendors,
  saving,
  onNavigate,
  onSave,
}: {
  doc: LlmSettingsDocument;
  vendors: VendorOption[];
  saving: boolean;
  onNavigate: (route: string | null) => void;
  onSave: (next: LlmSettingsDocument) => Promise<void>;
}) {
  const enabledCount = doc.connections.filter((connection) => connection.enabled).length;
  return (
    <div className="space-y-3">
      <ul className="space-y-2">
        {doc.connections.map((connection) => {
          const isDefault = connection.id === doc.defaultConnectionId;
          const lockedOn = connection.enabled && enabledCount === 1;
          return (
            <li key={connection.id} className="rounded-agent-md border border-agent-border p-2">
              <div className="flex items-start gap-2">
                <button
                  type="button"
                  data-testid="llm-connection-row"
                  onClick={() => onNavigate(connection.id)}
                  className="min-w-0 flex-1 text-left"
                >
                  <span className="flex items-center gap-2">
                    <span className="truncate text-xs font-medium text-agent-foreground">
                      {vendorName(connection, vendors)}
                    </span>
                    {isDefault && (
                      <span className="rounded bg-agent-muted px-1.5 py-0.5 text-[0.625rem] text-agent-muted-foreground">
                        {t('Default')}
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block truncate text-[0.6875rem] text-agent-muted-foreground">
                    {[hostLabel(connection.baseUrl), connection.model, keyStatus(connection)].filter(Boolean).join(' · ')}
                  </span>
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={connection.enabled}
                  aria-label={t('Show in chat')}
                  disabled={saving || lockedOn}
                  onClick={() => {
                    if (lockedOn) return;
                    void onSave({
                      ...doc,
                      connections: doc.connections.map((item) => (
                        item.id === connection.id ? { ...item, enabled: !item.enabled } : item
                      )),
                    });
                  }}
                  className="h-6 shrink-0 rounded-full border border-agent-border px-2 text-[0.6875rem] disabled:opacity-50"
                >
                  {connection.enabled ? t('On') : t('Off')}
                </button>
              </div>
              {!isDefault && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void onSave({
                    ...doc,
                    defaultConnectionId: connection.id,
                    connections: doc.connections.map((item) => (
                      item.id === connection.id ? { ...item, enabled: true } : item
                    )),
                  })}
                  className="mt-2 text-[0.6875rem] text-agent-muted-foreground hover:underline disabled:opacity-50"
                >
                  {t('Set as default')}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        data-testid="llm-add-provider"
        onClick={() => onNavigate('catalog')}
        className="rounded-agent-md border border-agent-border px-2 py-1 text-xs hover:bg-agent-muted"
      >
        {t('Add provider')}
      </button>
      <ChatDefaults doc={doc} saving={saving} onSave={onSave} />
    </div>
  );
}

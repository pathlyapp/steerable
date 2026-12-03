import { useCallback, useEffect, useState } from 'react';
import { LuLoaderCircle } from 'react-icons/lu';
import { t } from '@/i18n';
import { getHostBridge, hasHostBridge } from '@/lib/host-bridge';

/**
 * Search backend settings. `ddg` registers `web_search` with no key.
 * Tavily still needs a key. Empty Tavily + OpenAI hosted search is handled
 * on spawn, not here. DuckDuckGo is never a silent fallback.
 *
 * Saved to settings_kv; injected as STEERABLE_WEB_SEARCH_PROVIDER / API_KEY
 * on the next sidecar spawn (restart the app after saving).
 */

type SearchProvider = 'ddg' | 'tavily';

interface WebSearchSettingsWire {
  provider?: SearchProvider;
  apiKey?: string;
}

function readProvider(raw: unknown, fallback: SearchProvider): SearchProvider {
  if (raw === 'ddg' || raw === 'tavily') return raw;
  return fallback;
}

export function WebSearchSettingsPanel() {
  const [provider, setProvider] = useState<SearchProvider>('tavily');
  const [apiKey, setApiKey] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchSettings = useCallback(async () => {
    if (!hasHostBridge()) return;
    setLoading(true);
    setError(null);
    try {
      const res = await getHostBridge()!.localBackend.request<WebSearchSettingsWire | null>({
        method: 'GET',
        path: '/api/v2/local-settings/web-search',
      });
      setProvider(readProvider(res?.provider, 'tavily'));
      setApiKey(res?.apiKey ?? '');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchSettings();
  }, [fetchSettings]);

  const handleSave = async () => {
    if (!hasHostBridge()) return;
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const posted = provider;
      const saved = await getHostBridge()!.localBackend.request<WebSearchSettingsWire>({
        method: 'POST',
        path: '/api/v2/local-settings/web-search',
        body: { provider: posted, apiKey: apiKey.trim() },
      });
      // Old main processes echo `{ apiKey }` only. Missing provider must not
      // snap the radio back to Tavily — keep what the user just saved.
      const nextProvider = readProvider(saved?.provider, posted);
      setProvider(nextProvider);
      setApiKey(saved?.apiKey ?? '');
      if (nextProvider === 'ddg') {
        setStatus(
          t('Saved. After you restart the app, the sidecar registers free search (DuckDuckGo).'),
        );
      } else if (saved?.apiKey) {
        setStatus(t('Saved. After you restart the app, the sidecar registers web_search.'));
      } else {
        setStatus(
          t(
            'Saved. Without a key the model has no search tool (OpenAI can use the chat credentials for hosted search).',
          ),
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {loading ? (
        <div className="flex items-center gap-2 py-2 text-xs text-agent-muted-foreground">
          <LuLoaderCircle className="h-3.5 w-3.5 animate-spin" />
          {t('Loading search settings...')}
        </div>
      ) : (
        <div className="divide-y divide-agent-border/60 border-t border-b border-agent-border/60">
          <div className="space-y-2 py-3.5">
            <label className="block text-xs font-medium text-agent-foreground">
              {t('Search backend')}
            </label>
            <div className="grid grid-cols-2 gap-2.5">
              {(
                [
                  { value: 'ddg', label: 'Free', hint: 'DuckDuckGo, no key needed' },
                  {
                    value: 'tavily',
                    label: 'Tavily',
                    hint: 'Needs an API key, more reliable results',
                  },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  data-testid={`web-search-provider-${opt.value}`}
                  onClick={() => setProvider(opt.value)}
                  className={`rounded-lg border px-3 py-2.5 text-left transition-colors ${
                    provider === opt.value
                      ? 'border-agent-foreground/40 bg-agent-foreground/5'
                      : 'border-agent-border bg-agent-canvas hover:bg-agent-muted/40'
                  }`}
                >
                  <div className="text-xs font-medium text-agent-foreground">{t(opt.label)}</div>
                  <div className="mt-0.5 text-[0.6875rem] text-agent-muted-foreground">
                    {t(opt.hint)}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {provider === 'tavily' && (
            <div className="space-y-1.5 py-3.5">
              <label className="block text-xs font-medium text-agent-foreground">
                Tavily API Key
              </label>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={t('tvly-... (leave blank = do not register Tavily)')}
                className="h-8 w-full rounded-md border border-agent-border bg-agent-canvas px-3 font-mono text-xs text-agent-foreground focus:outline-none focus:ring-2 focus:ring-agent-foreground/30"
                autoComplete="off"
              />
            </div>
          )}

          <div className="flex items-center justify-between gap-4 py-3.5">
            <p className="text-xs leading-relaxed text-agent-muted-foreground">
              {provider === 'ddg'
                ? t(
                    'The free backend uses the public DuckDuckGo search page and needs no key. Quality and reliability are lower than Tavily, and networks in mainland China may need a system proxy. Harbor evaluations still turn off network tools.',
                  )
                : t(
                    'GLM / OpenRouter / DeepSeek need this key. OpenAI (api.openai.com) can use the chat credentials for hosted search with no extra setup. Harbor evaluations still turn off network tools.',
                  )}
            </p>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className={`h-8 shrink-0 rounded-full px-4 text-xs font-medium transition-all ${
                saving
                  ? 'cursor-not-allowed bg-agent-muted text-agent-muted-foreground'
                  : 'bg-agent-foreground text-agent-canvas hover:opacity-90'
              }`}
            >
              {saving ? <LuLoaderCircle className="h-3 w-3 animate-spin" /> : t('Save')}
            </button>
          </div>
        </div>
      )}

      {status && (
        <p className="rounded-md border border-agent-border/50 bg-agent-muted/30 px-3 py-2 text-xs text-agent-muted-foreground">
          {status}
        </p>
      )}

      {error && (
        <div className="rounded-agent-md border border-agent-destructive/20 bg-agent-destructive/10 p-2.5 text-xs text-agent-destructive">
          {error}
        </div>
      )}
    </div>
  );
}

import { useEffect, useState } from 'react';
import { LuChevronDown, LuChevronUp, LuRefreshCw } from 'react-icons/lu';
import { t } from '@/i18n';
import { hasHostBridge } from '@/lib/host-bridge';
import {
  getModelCatalogStatus,
  refreshModelCatalog,
  updateModelCatalogSettings,
  type ModelCatalogStatus,
} from '@/lib/local-api';

function formatShortDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso.slice(0, 10);
  return new Date(parsed).toISOString().slice(0, 10);
}

function formatDateTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const d = new Date(parsed);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isValidCatalogUrlInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    }
    return false;
  } catch {
    return false;
  }
}

export function ModelCatalogStatusCard() {
  const [status, setStatus] = useState<ModelCatalogStatus | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'muted' | 'error'; text: string; title?: string } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [urlDraft, setUrlDraft] = useState('');
  const [urlError, setUrlError] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);

  useEffect(() => {
    if (!hasHostBridge()) return;
    let active = true;
    getModelCatalogStatus()
      .then((data) => {
        if (!active) return;
        setStatus(data);
        setUrlDraft(data.customSourceUrl ?? '');
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  if (!status) return null;

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setNotice(null);
    try {
      const { result, status: next } = await refreshModelCatalog();
      setStatus(next);
      setUrlDraft(next.customSourceUrl ?? '');
      if (result.outcome === 'updated') {
        setNotice({
          kind: 'ok',
          text: t('Catalog updated ({count} models).', { count: result.modelCount ?? next.modelCount ?? 0 }),
        });
      } else if (result.outcome === 'not_modified') {
        setNotice({ kind: 'muted', text: t('Catalog is already up to date.') });
      } else {
        setNotice({
          kind: 'error',
          text: t('Catalog update failed. Continuing with the current catalog.'),
          title: result.error,
        });
      }
    } catch (err) {
      setNotice({
        kind: 'error',
        text: t('Catalog update failed. Continuing with the current catalog.'),
        title: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setRefreshing(false);
    }
  };

  const handleToggleAutoUpdate = async (autoUpdate: boolean) => {
    if (savingSettings || status.autoUpdateLockedByEnv) return;
    setSavingSettings(true);
    try {
      const next = await updateModelCatalogSettings({ autoUpdate });
      setStatus((prev) => (prev ? { ...prev, ...next } : next));
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveSourceUrl = async () => {
    const trimmed = urlDraft.trim();
    if (!isValidCatalogUrlInput(trimmed)) {
      setUrlError(t('Enter a valid https:// URL or leave blank.'));
      return;
    }
    setUrlError('');
    if ((status.customSourceUrl ?? '') === trimmed) return;
    setSavingSettings(true);
    try {
      const next = await updateModelCatalogSettings({ sourceUrl: trimmed || null });
      setStatus((prev) => (prev ? { ...prev, ...next } : next));
      setUrlDraft(next.customSourceUrl ?? '');
    } catch (err) {
      setUrlError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSettings(false);
    }
  };

  const sourceLabel = status.source === 'cache' ? t('Synced cache') : t('Bundled snapshot');
  const dateLabel = formatShortDate(status.generatedAt);
  const countLabel = status.modelCount != null ? t('{count} models', { count: status.modelCount }) : null;
  const autoLabel = status.autoUpdate ? t('Auto-update on') : t('Auto-update off');
  const summaryParts = [sourceLabel, dateLabel, countLabel, autoLabel].filter(Boolean);

  return (
    <section
      data-testid="llm-catalog-status-card"
      className="space-y-2 border-t border-agent-border pt-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold text-agent-foreground">
            {t('Model capability catalog')}
          </h3>
          <p className="mt-0.5 text-[0.6875rem] text-agent-muted-foreground">
            {summaryParts.join(' · ')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="llm-catalog-refresh"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            className="inline-flex h-7 items-center gap-1.5 rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground transition-colors hover:bg-agent-foreground/5 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <LuRefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            {refreshing ? t('Checking…') : t('Check for updates')}
          </button>
          <button
            type="button"
            data-testid="llm-catalog-advanced-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex h-7 items-center gap-0.5 rounded-agent-md px-1.5 text-[0.6875rem] text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground"
          >
            {t('Advanced')}
            {expanded ? <LuChevronUp className="h-3.5 w-3.5" /> : <LuChevronDown className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {notice && (
        <p
          data-testid="llm-catalog-notice"
          title={notice.title}
          className={`text-[0.6875rem] ${
            notice.kind === 'error'
              ? 'text-agent-destructive'
              : notice.kind === 'ok'
                ? 'text-agent-foreground'
                : 'text-agent-muted-foreground'
          }`}
        >
          {notice.text}
        </p>
      )}

      {expanded && (
        <div className="space-y-2.5 rounded-agent-md border border-agent-border/60 bg-agent-muted/20 p-2.5">
          <label className="flex items-center gap-2 text-xs text-agent-foreground">
            <input
              type="checkbox"
              data-testid="llm-catalog-auto-update"
              checked={status.autoUpdate}
              disabled={savingSettings || status.autoUpdateLockedByEnv}
              onChange={(e) => void handleToggleAutoUpdate(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-agent-border"
            />
            <span>{t('Check for catalog updates automatically (every 24 hours in background)')}</span>
          </label>

          <label className="block space-y-1">
            <span className="text-[0.6875rem] text-agent-muted-foreground">
              {t('Custom catalog URL (optional)')}
            </span>
            <input
              type="url"
              data-testid="llm-catalog-source-url"
              value={urlDraft}
              disabled={savingSettings}
              placeholder={t('Leave blank for default (supports internal mirrors)')}
              onChange={(e) => {
                setUrlDraft(e.target.value);
                if (urlError) setUrlError('');
              }}
              onBlur={() => void handleSaveSourceUrl()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleSaveSourceUrl();
                }
              }}
              className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
            />
            {urlError && (
              <p className="text-[0.6875rem] text-agent-destructive">{urlError}</p>
            )}
          </label>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.6875rem] text-agent-muted-foreground">
            {status.checkedAt && (
              <span>{t('Last checked: {time}', { time: formatDateTime(status.checkedAt) ?? status.checkedAt })}</span>
            )}
            <span className="truncate" title={status.sourceUrl}>
              {status.sourceUrl}
            </span>
            {status.lastError && (
              <span className="truncate text-agent-destructive" title={status.lastError}>
                {status.lastError}
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

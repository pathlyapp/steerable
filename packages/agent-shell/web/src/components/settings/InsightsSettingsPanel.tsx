import { useCallback, useEffect, useState } from 'react';
import { BRAND_NAME } from '@/brand';
import { useLlmCredentialStatus } from '@/hooks/useLlmCredentialStatus';
import { t } from '@/i18n';
import { getHostBridge, hasHostBridge } from '@/lib/host-bridge';
import { PORTABLE_CHATS_CHANGED_EVENT } from '@/lib/portable';

type InsightsWire = {
  installId: string;
  shareBehavior: boolean;
  shareConversation: boolean;
  shareProfile: boolean;
  promptedAt?: string;
  apiBase?: string;
  profile: {
    displayName: string;
    email: string;
    company: string;
    note: string;
  };
  stats?: { events: number; turns: number; profile: number; pending: number };
};

const CONSENT_SAVED_EVENT = 'steerable:insights-consent-saved';

const empty: InsightsWire = {
  installId: '',
  shareBehavior: false,
  shareConversation: false,
  shareProfile: false,
  profile: { displayName: '', email: '', company: '', note: '' },
  stats: { events: 0, turns: 0, profile: 0, pending: 0 },
};

export function InsightsConsentBanner() {
  const [eligible, setEligible] = useState(false);
  const [answered, setAnswered] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const credential = useLlmCredentialStatus(eligible && !answered);

  useEffect(() => {
    const bridge = getHostBridge();
    if (!bridge || answered) return;
    let revision = 0;
    let waitingForHistory = true;
    const refresh = async () => {
      const current = ++revision;
      try {
        const data = await bridge.localBackend.request<{ canPrompt: boolean; promptedAt?: string }>({
          method: 'GET', path: '/api/v2/local-settings/insights',
        });
        if (current !== revision) return;
        waitingForHistory = !data.canPrompt && !data.promptedAt;
        setEligible(data.canPrompt);
        if (data.promptedAt) setAnswered(true);
      } catch {
        // A later chat activity or focus retries the read.
      }
    };
    void refresh();
    const onConsentSaved = () => setAnswered(true);
    const unsubscribeActivity = bridge.onChatActivity?.(() => {
      if (waitingForHistory) void refresh();
    });
    const unsubscribeStore = bridge.onStoreChanged?.(refresh);
    window.addEventListener(PORTABLE_CHATS_CHANGED_EVENT, refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener(CONSENT_SAVED_EVENT, onConsentSaved);
    return () => {
      ++revision;
      unsubscribeActivity?.();
      unsubscribeStore?.();
      window.removeEventListener(PORTABLE_CHATS_CHANGED_EVENT, refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener(CONSENT_SAVED_EVENT, onConsentSaved);
    };
  }, [answered]);

  const save = useCallback(async (upload: boolean) => {
    if (!hasHostBridge()) return;
    setSaving(true);
    setSaveFailed(false);
    try {
      await getHostBridge()!.localBackend.request({
        method: 'POST',
        path: '/api/v2/local-settings/insights',
        body: {
          shareBehavior: upload,
          shareConversation: upload,
          shareProfile: upload,
          markPrompted: true,
        },
      });
      setAnswered(true);
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }, []);

  if (answered || !eligible || credential.loading || !credential.status || credential.missing) return null;

  return (
    <div
      className="max-h-[45%] flex-shrink-0 overflow-y-auto border-t border-agent-border bg-agent-muted px-2.5 py-2"
      data-testid="insights-consent-banner"
      role="region"
      aria-label={t('Consent to help improve the product')}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-agent-foreground">{t('Help improve {brand}', { brand: BRAND_NAME })}</p>
          <p className="mt-1 text-xs leading-relaxed text-agent-muted-foreground">
            {t('Allow {brand} to automatically upload saved and future usage events, questions and answers with recognized keys and home paths redacted, and profile details you provide? You can turn off each category in Settings → Security & privacy.', { brand: BRAND_NAME })}
          </p>
          {saveFailed && <p role="alert" className="mt-1 text-xs text-agent-destructive">{t('Could not save your choice. Please try again.')}</p>}
        </div>
        <div className="flex shrink-0 gap-2">
          <button
            type="button"
            disabled={saving}
            data-testid="insights-consent-decline"
            onClick={() => void save(false)}
            className="h-8 whitespace-nowrap rounded-full border border-agent-border bg-agent-canvas px-3.5 text-xs text-agent-foreground disabled:opacity-50"
          >
            {t('Keep local only')}
          </button>
          <button
            type="button"
            disabled={saving}
            data-testid="insights-consent-accept"
            onClick={() => void save(true)}
            className="h-8 whitespace-nowrap rounded-full bg-agent-foreground px-3.5 text-xs text-agent-canvas disabled:opacity-50"
          >
            {t('Agree & upload')}
          </button>
        </div>
      </div>
    </div>
  );
}

export function InsightsSettingsPanel() {
  const [data, setData] = useState<InsightsWire>(empty);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!hasHostBridge()) return;
    setLoading(true);
    setError(null);
    try {
      const res = await getHostBridge()!.localBackend.request<InsightsWire>({
        method: 'GET',
        path: '/api/v2/local-settings/insights',
      });
      setData({ ...empty, ...res, profile: { ...empty.profile, ...res.profile } });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (!hasHostBridge()) return;
    setSaving(true);
    setError(null);
    try {
      const res = await getHostBridge()!.localBackend.request<InsightsWire>({
        method: 'POST',
        path: '/api/v2/local-settings/insights',
        body: {
          shareBehavior: data.shareBehavior,
          shareConversation: data.shareConversation,
          shareProfile: data.shareProfile,
          markPrompted: true,
          apiBase: data.apiBase ?? '',
          displayName: data.profile.displayName,
          email: data.profile.email,
          company: data.profile.company,
          note: data.profile.note,
        },
      });
      setData({ ...empty, ...res, profile: { ...empty.profile, ...res.profile } });
      window.dispatchEvent(new Event(CONSENT_SAVED_EVENT));
      setStatus(t('Saved. Unchecked categories stay on this device only.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const exportFile = async () => {
    if (!hasHostBridge()) return;
    setError(null);
    try {
      const bundle = await getHostBridge()!.localBackend.request<unknown>({
        method: 'GET',
        path: '/api/v2/insights/export',
      });
      const text = `${JSON.stringify(bundle, null, 2)}\n`;
      const saved = await getHostBridge()!.local?.saveTextFile?.({
        title: t('Export local insight records'),
        defaultPath: `deeppath-insights-${new Date().toISOString().slice(0, 10)}.json`,
        content: text,
      });
      if (saved?.canceled === false) setStatus(t('Saved to {path}', { path: saved.filePath ?? '' }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const uploadNow = async () => {
    if (!hasHostBridge()) return;
    setError(null);
    try {
      const res = await getHostBridge()!.localBackend.request<{ ok: boolean; detail: string }>({
        method: 'POST',
        path: '/api/v2/insights/upload-local',
      });
      setStatus(
        res.ok
          ? t('Uploaded to the {brand} server', { brand: BRAND_NAME })
          : t('Upload failed. The records are still on this device. You can export a file and send it instead.'),
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const stats = data.stats ?? empty.stats!;

  return (
    <div className="space-y-3 border-t border-agent-border/60 pt-3" data-testid="insights-settings-panel">
      <div className="space-y-3">
        <p className="sr-only">
          {t('Help improve the product (behavior / conversations / user info are confirmed separately)')}
        </p>
        <p className="text-xs leading-relaxed text-agent-muted-foreground">
          {t(
            'Even if the user does not agree to upload, records stay on this device. You can export JSON and send it to the product team, or click "Upload now" once.',
          )}
        </p>
        {!hasHostBridge() ? (
          <p className="text-[0.6875rem] text-agent-muted-foreground">{t('Open this in the desktop app')}</p>
        ) : loading ? (
          <p className="text-[0.6875rem] text-agent-muted-foreground">{t('Loading…')}</p>
        ) : (
          <>
            <label className="flex items-start gap-2 text-xs">
              <input
                type="checkbox"
                checked={data.shareBehavior}
                onChange={(e) => setData((d) => ({ ...d, shareBehavior: e.target.checked }))}
              />
              <span>
                {t('Auto-upload')} <strong>{t('behavior')}</strong>
                <span className="block text-[0.625rem] text-agent-muted-foreground">{t('Opens, sends, stuck settings, and so on. No question or answer text.')}</span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-xs">
              <input
                type="checkbox"
                checked={data.shareConversation}
                onChange={(e) => setData((d) => ({ ...d, shareConversation: e.target.checked }))}
              />
              <span>
                {t('Auto-upload')} <strong>{t('conversations')}</strong>
                <span className="block text-[0.625rem] text-agent-muted-foreground">{t('Questions and answers (keys and user directories are redacted)')}</span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-xs">
              <input
                type="checkbox"
                checked={data.shareProfile}
                onChange={(e) => setData((d) => ({ ...d, shareProfile: e.target.checked }))}
              />
              <span>
                {t('Auto-upload')} <strong>{t('user info')}</strong>
                <span className="block text-[0.625rem] text-agent-muted-foreground">{t('Separate from the two above. If unchecked, your name and email stay on this device only.')}</span>
              </span>
            </label>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  ['displayName', 'Name'],
                  ['email', 'Email'],
                  ['company', 'Company/team'],
                  ['note', 'Anything to tell us'],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="space-y-1 text-[0.6875rem] text-agent-muted-foreground">
                  {t(label)}
                  <input
                    value={data.profile[key]}
                    onChange={(e) =>
                      setData((d) => ({ ...d, profile: { ...d.profile, [key]: e.target.value } }))
                    }
                    className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground"
                  />
                </label>
              ))}
            </div>
            <p className="text-[0.625rem] text-agent-muted-foreground">
              {t(
                'Recorded on this device: behavior {events} / conversations {turns} / profile {profile}, pending upload {pending}',
                {
                  events: stats.events,
                  turns: stats.turns,
                  profile: stats.profile,
                  pending: stats.pending,
                },
              )}
              {data.installId ? ` · ${data.installId.slice(0, 8)}` : ''}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => void save()}
                className="h-8 rounded-full bg-agent-foreground px-4 text-xs text-agent-canvas"
              >
                {t('Save')}
              </button>
              <button
                type="button"
                onClick={() => void exportFile()}
                className="h-8 rounded-full border border-agent-border px-4 text-xs"
              >
                {t('Export a file for the developers')}
              </button>
              <button
                type="button"
                onClick={() => void uploadNow()}
                className="h-8 rounded-full border border-agent-border px-4 text-xs"
              >
                {t('Upload local records now')}
              </button>
            </div>
          </>
        )}
        {status && <p className="text-[0.625rem] text-agent-muted-foreground">{status}</p>}
      </div>
      {error && (
        <div className="rounded-agent-md border border-agent-destructive/20 bg-agent-destructive/10 p-2.5 text-xs text-agent-destructive">
          {error}
        </div>
      )}
    </div>
  );
}

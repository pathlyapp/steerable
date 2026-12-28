import { useCallback, useEffect, useState } from 'react';
import { LuCheck, LuLoaderCircle } from 'react-icons/lu';
import { t } from '@/i18n';
import { getHostBridge, hasHostBridge } from '@/lib/host-bridge';
import {
  SettingRow,
  SettingSection,
  SettingSegmented,
} from './primitives';

export type MemoryScopeTab = 'user' | 'workspace' | 'tenant';
export type MemoryPermissionMode = 'off' | 'ask' | 'auto';

export interface RefinementItemDto {
  id: string;
  normalizedHash: string;
  scope: MemoryScopeTab;
  content: string;
  humanEdited: boolean;
  status: 'active' | 'ordinary' | 'withdrawn';
  createdAt: string;
  expiresAt: string | null;
}

interface MemoryApiResponse {
  permissionMode: MemoryPermissionMode;
  scope: MemoryScopeTab;
  scopeId: string;
  contentMarkdown: string;
  contentSha256: string;
  bytesUsed: number;
  maxBytes: number;
  linesUsed: number;
  maxLines: number;
  refinements: RefinementItemDto[];
  revokedHashes: string[];
}

async function requestMemoryApi(
  method: 'GET' | 'PUT' | 'POST' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; data: Record<string, unknown> }> {
  if (hasHostBridge()) {
    const bridge = getHostBridge();
    if (!bridge?.localBackend) return { status: 503, data: {} };
    try {
      const res = await bridge.localBackend.request<Record<string, unknown>>({
        method,
        path,
        body,
      });
      if (
        res &&
        typeof res === 'object' &&
        typeof (res as { status?: unknown }).status === 'number' &&
        'data' in res
      ) {
        return {
          status: Number((res as { status: number }).status),
          data: ((res as { data?: unknown }).data ?? {}) as Record<string, unknown>,
        };
      }
      return { status: 200, data: (res ?? {}) as Record<string, unknown> };
    } catch (err) {
      const status =
        typeof (err as { status?: unknown })?.status === 'number'
          ? Number((err as { status: number }).status)
          : 500;
      return {
        status,
        data: { message: err instanceof Error ? err.message : String(err) },
      };
    }
  }
  if (typeof fetch !== 'function' || !path.startsWith('http') && typeof window !== 'undefined' && window.location?.origin === 'null') {
    return { status: 503, data: {} };
  }
  try {
    const resp = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: resp.status, data: json };
  } catch {
    return { status: 503, data: {} };
  }
}

export interface MemorySettingsPanelProps {
  initialScope?: MemoryScopeTab;
  workspaceId?: string;
  defaultProjectId?: string;
  showTenantTab?: boolean;
  isAdmin?: boolean;
}

interface WorkspaceProjectOption {
  id: string;
  name: string;
  folderPath: string;
}

export function MemorySettingsPanel({
  initialScope,
  workspaceId = 'default',
  defaultProjectId,
  showTenantTab = false,
  isAdmin = true,
}: MemorySettingsPanelProps) {
  const [scope, setScope] = useState<MemoryScopeTab>(initialScope ?? 'user');
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>(workspaceId || 'default');
  const [projects, setProjects] = useState<WorkspaceProjectOption[]>([]);
  const [permissionMode, setPermissionMode] = useState<MemoryPermissionMode>('ask');
  const [markdown, setMarkdown] = useState('');
  const [savedMarkdown, setSavedMarkdown] = useState('');
  const [baseHash, setBaseHash] = useState('');
  const [bytesUsed, setBytesUsed] = useState(0);
  const [maxBytes, setMaxBytes] = useState(16384);
  const [linesUsed, setLinesUsed] = useState(0);
  const [maxLines, setMaxLines] = useState(200);
  const [refinements, setRefinements] = useState<RefinementItemDto[]>([]);
  const [revokedHashes, setRevokedHashes] = useState<string[]>([]);
  const [conflictBanner, setConflictBanner] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedOk, setSavedOk] = useState(false);

  useEffect(() => {
    if (initialScope) {
      setScope(initialScope);
    }
  }, [initialScope]);

  useEffect(() => {
    if (workspaceId) {
      setSelectedWorkspaceId(workspaceId);
    }
  }, [workspaceId]);

  useEffect(() => {
    let cancelled = false;
    void requestMemoryApi('GET', '/api/v2/projects').then((res) => {
      if (cancelled || res.status !== 200) return;
      const rawProjects = res.data.projects;
      if (!Array.isArray(rawProjects)) return;
      const valid = rawProjects
        .filter(
          (item): item is WorkspaceProjectOption =>
            Boolean(
              item &&
                typeof item === 'object' &&
                typeof (item as { folderPath?: unknown }).folderPath === 'string' &&
                (item as { folderPath: string }).folderPath.trim().length > 0,
            ),
        )
        .map((item) => ({
          id: String(item.id ?? item.folderPath),
          name: String(item.name || item.folderPath),
          folderPath: item.folderPath,
        }));
      setProjects(valid);
      if (workspaceId === 'default' && defaultProjectId) {
        const matched = valid.find((p) => p.id === defaultProjectId);
        if (matched?.folderPath) {
          setSelectedWorkspaceId((cur) => (cur === 'default' ? matched.folderPath : cur));
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [defaultProjectId, workspaceId]);

  const loadScope = useCallback(
    async (targetScope: MemoryScopeTab, targetWorkspaceId = selectedWorkspaceId) => {
      const scopeParam =
        targetScope === 'workspace' ? `&scopeId=${encodeURIComponent(targetWorkspaceId)}` : '';
      const res = await requestMemoryApi(
        'GET',
        `/api/v2/memory?scope=${targetScope}${scopeParam}`,
      );
      if (res.status === 200) {
        const d = res.data as unknown as MemoryApiResponse;
        const content = d.contentMarkdown ?? '';
        setPermissionMode(d.permissionMode ?? 'ask');
        setMarkdown(content);
        setSavedMarkdown(content);
        setBaseHash(d.contentSha256 ?? '');
        setBytesUsed(d.bytesUsed ?? 0);
        setMaxBytes(d.maxBytes || 16384);
        setLinesUsed(d.linesUsed ?? 0);
        setMaxLines(d.maxLines || 200);
        setRefinements(Array.isArray(d.refinements) ? d.refinements : []);
        setRevokedHashes(Array.isArray(d.revokedHashes) ? d.revokedHashes : []);
        setConflictBanner(false);
      }
    },
    [selectedWorkspaceId],
  );

  useEffect(() => {
    void loadScope(scope, selectedWorkspaceId);
  }, [scope, selectedWorkspaceId, loadScope]);

  const handleModeChange = async (nextMode: MemoryPermissionMode) => {
    setPermissionMode(nextMode);
    await requestMemoryApi('PUT', '/api/v2/memory', { permissionMode: nextMode });
  };

  const readOnly = scope === 'tenant' && !isAdmin;
  const isDirty = markdown !== savedMarkdown;

  const handleSave = async () => {
    if (readOnly) return;
    setSaving(true);
    setSavedOk(false);
    try {
      const res = await requestMemoryApi('PUT', '/api/v2/memory', {
        scope,
        ...(scope === 'workspace' ? { scopeId: selectedWorkspaceId } : {}),
        contentMarkdown: markdown,
        baseHash,
      });
      if (res.status === 409) {
        setConflictBanner(true);
        return;
      }
      if (res.status === 200) {
        await loadScope(scope, selectedWorkspaceId);
        setSavedOk(true);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleRefinementAction = async (
    id: string,
    action: 'renew' | 'convert' | 'withdraw',
  ) => {
    await requestMemoryApi('POST', `/api/v2/memory/refinements/${encodeURIComponent(id)}/${action}`, {
      workspaceId: selectedWorkspaceId,
    });
    await loadScope(scope, selectedWorkspaceId);
  };

  const activeRefinements = refinements.filter((r) => r.status === 'active');
  const ratio = Math.min(100, Math.round((bytesUsed / Math.max(1, maxBytes)) * 100));

  const modeDescription =
    permissionMode === 'off'
      ? t('Do not extract or save memories from conversations automatically.')
      : permissionMode === 'ask'
        ? t('Ask for your confirmation before saving newly detected preferences.')
        : t('Automatically remember stable preferences and workspace conventions.');

  const scopeDescription =
    scope === 'user'
      ? t('Personal preferences and habits applied across all projects and chats.')
      : scope === 'workspace'
        ? t('Conventions and context scoped to the current project workspace.')
        : t('Shared rules enforced across all members in your department.');

  const scopeTabs: Array<{ id: MemoryScopeTab; label: string; testId: string }> = [
    { id: 'user', label: t('Personal memory'), testId: 'memory-tab-user' },
    { id: 'workspace', label: t('Project memory'), testId: 'memory-tab-workspace' },
    ...(showTenantTab
      ? [{ id: 'tenant' as const, label: t('Department shared rules'), testId: 'memory-tab-tenant' }]
      : []),
  ];

  return (
    <div data-testid="memory-settings-panel" className="space-y-6 text-xs">
      {/* ───── 记忆模式（极简细分割线行 + 标准紧凑分段胶囊）───── */}
      <SettingSection>
        <SettingRow
          title={t('Memory mode')}
          description={modeDescription}
          control={
            <SettingSegmented
              value={permissionMode}
              onChange={(val) => void handleModeChange(val)}
              ariaLabel={t('Memory mode')}
              options={[
                { value: 'off', label: t('Off'), testId: 'memory-mode-off' },
                { value: 'ask', label: t('Ask before saving'), testId: 'memory-mode-ask' },
                { value: 'auto', label: t('Remember automatically'), testId: 'memory-mode-auto' },
              ]}
            />
          }
        />
      </SettingSection>

      {/* ───── MEMORY.md 作用域切换与编辑工作台 ───── */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex items-center rounded-lg bg-agent-muted/70 p-0.5 ring-1 ring-inset ring-agent-border/60">
            {scopeTabs.map((tab) => {
              const active = scope === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={tab.testId}
                  onClick={() => {
                    setSavedOk(false);
                    setScope(tab.id);
                  }}
                  className={[
                    'h-7 rounded-md px-3 text-xs transition-all',
                    active
                      ? 'bg-agent-canvas font-medium text-agent-foreground shadow-2xs ring-1 ring-inset ring-agent-border/60'
                      : 'text-agent-muted-foreground hover:text-agent-foreground',
                  ].join(' ')}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 text-[0.6875rem] text-agent-muted-foreground">
            {scope === 'workspace' &&
            (projects.length > 0 || selectedWorkspaceId !== 'default') ? (
              <select
                data-testid="memory-workspace-select"
                aria-label={t('Select project workspace')}
                value={selectedWorkspaceId}
                onChange={(e) => {
                  setSavedOk(false);
                  setSelectedWorkspaceId(e.target.value);
                }}
                className="h-7 max-w-[14rem] truncate rounded-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground focus:border-agent-foreground/40 focus:outline-none"
              >
                <option value="default">{t('Unlinked workspace (default)')}</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.folderPath}>
                    {p.name}
                  </option>
                ))}
                {selectedWorkspaceId !== 'default' &&
                !projects.some((p) => p.folderPath === selectedWorkspaceId) ? (
                  <option value={selectedWorkspaceId}>{selectedWorkspaceId}</option>
                ) : null}
              </select>
            ) : null}
            <span data-testid="memory-quota-label" className="tabular-nums">
              {(bytesUsed / 1024).toFixed(1)} / {(maxBytes / 1024).toFixed(1)} KB ({ratio}% · {linesUsed}/{maxLines})
            </span>
            <div className="h-1.5 w-24 overflow-hidden rounded-full bg-agent-border/80">
              <div
                data-testid="memory-quota-bar"
                className={[
                  'h-full rounded-full transition-all',
                  ratio >= 90
                    ? 'bg-rose-500'
                    : ratio >= 70
                      ? 'bg-amber-500'
                      : 'bg-agent-foreground',
                ].join(' ')}
                style={{ width: `${ratio}%` }}
              />
            </div>
          </div>
        </div>

        <p className="text-xs leading-relaxed text-agent-muted-foreground">{scopeDescription}</p>

        {/* Optimistic lock conflict banner */}
        {conflictBanner ? (
          <div
            role="alert"
            data-testid="memory-conflict-banner"
            className="flex items-center justify-between gap-2 rounded-agent-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-900 dark:text-amber-200"
          >
            <span>{t('Memory changed in another session. Reload before saving.')}</span>
            <button
              type="button"
              data-testid="memory-conflict-reload"
              onClick={() => void loadScope(scope)}
              className="h-6 shrink-0 rounded-full bg-amber-600 px-2.5 text-xs font-medium text-white hover:bg-amber-700"
            >
              {t('Reload')}
            </button>
          </div>
        ) : null}

        {/* MEMORY.md editor */}
        <div className="space-y-2.5">
          <textarea
            rows={10}
            readOnly={readOnly}
            value={markdown}
            onChange={(e) => {
              setMarkdown(e.target.value);
              if (savedOk) setSavedOk(false);
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                void handleSave();
              }
            }}
            placeholder={t(
              '- Reply in Chinese with conclusions first\n- Use strict TypeScript and concise comments',
            )}
            aria-label={t('Memory markdown editor')}
            data-testid="memory-markdown-editor"
            className="w-full rounded-agent-md border border-agent-border bg-agent-canvas p-3 font-mono text-xs leading-relaxed text-agent-foreground placeholder:text-agent-muted-foreground/60 focus:border-agent-foreground/40 focus:outline-none focus:ring-2 focus:ring-agent-foreground/15"
          />
          {!readOnly ? (
            <div className="flex items-center justify-between gap-3">
              <div className="text-[0.6875rem] text-agent-muted-foreground">
                {isDirty ? (
                  <span>{t('Unsaved changes · press ⌘S / Ctrl+S to save')}</span>
                ) : savedOk ? (
                  <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                    <LuCheck className="h-3.5 w-3.5" />
                    {t('Saved')}
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                data-testid="memory-save-btn"
                className={[
                  'inline-flex h-8 items-center gap-1.5 rounded-full px-4 text-xs font-medium transition-all disabled:opacity-50',
                  isDirty
                    ? 'bg-agent-foreground text-agent-canvas hover:opacity-90'
                    : 'border border-agent-border bg-agent-canvas text-agent-foreground hover:bg-agent-muted/60',
                ].join(' ')}
              >
                {saving ? <LuLoaderCircle className="h-3.5 w-3.5 animate-spin" /> : null}
                <span>{t('Save memory')}</span>
              </button>
            </div>
          ) : (
            <p className="text-[0.6875rem] text-agent-muted-foreground">
              {t('Read-only: only administrators can edit department shared rules.')}
            </p>
          )}
        </div>
      </div>

      {/* Active RSI refinement review queue */}
      {activeRefinements.length > 0 ? (
        <div className="space-y-2 border-t border-agent-border/60 pt-4">
          <div className="font-semibold text-agent-foreground">
            {t('Refinement notes pending review (30-day expiry)')}
          </div>
          <div className="divide-y divide-agent-border/60 border-t border-b border-agent-border/60">
            {activeRefinements.map((item) => (
              <div
                key={item.id}
                data-testid={`memory-refinement-${item.id}`}
                className="flex flex-wrap items-center justify-between gap-3 py-3"
              >
                <div className="space-y-0.5">
                  <div className="text-agent-foreground">{item.content}</div>
                  <div className="font-mono text-[0.6875rem] text-agent-muted-foreground">
                    {item.id}
                    {item.expiresAt ? ` · ${t('Expires')} ${item.expiresAt.slice(0, 10)}` : ''}
                  </div>
                </div>
                {!readOnly ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-testid={`memory-renew-${item.id}`}
                      onClick={() => void handleRefinementAction(item.id, 'renew')}
                      className="h-7 rounded-full border border-agent-border bg-agent-canvas px-2.5 text-agent-foreground hover:bg-agent-muted/60"
                    >
                      {t('Renew 30d')}
                    </button>
                    <button
                      type="button"
                      data-testid={`memory-convert-${item.id}`}
                      onClick={() => void handleRefinementAction(item.id, 'convert')}
                      className="h-7 rounded-full border border-agent-border bg-agent-canvas px-2.5 text-agent-foreground hover:bg-agent-muted/60"
                    >
                      {t('Make ordinary')}
                    </button>
                    <button
                      type="button"
                      data-testid={`memory-withdraw-${item.id}`}
                      onClick={() => void handleRefinementAction(item.id, 'withdraw')}
                      className="h-7 rounded-full border border-agent-destructive/30 px-2.5 text-agent-destructive hover:bg-agent-destructive/10"
                    >
                      {t('Withdraw')}
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Revoked hashes count */}
      {revokedHashes.length > 0 ? (
        <div className="text-[0.6875rem] text-agent-muted-foreground" data-testid="memory-revoked-summary">
          {t('{count} withdrawn items blocked from re-learning.', {
            count: String(revokedHashes.length),
          })}
        </div>
      ) : null}
    </div>
  );
}

export default MemorySettingsPanel;

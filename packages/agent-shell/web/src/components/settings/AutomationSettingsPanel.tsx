import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  LuChevronDown,
  LuChevronRight,
  LuClock,
  LuLoaderCircle,
  LuPlay,
  LuPlus,
  LuRefreshCw,
  LuToggleLeft,
  LuToggleRight,
  LuTrash2,
  LuWebhook,
} from 'react-icons/lu';
import { t } from '@/i18n';
import { getHostBridge, hasHostBridge } from '@/lib/host-bridge';

export interface ScheduledJobInfo {
  id: string;
  name: string;
  scheduleKind: 'cron' | 'once';
  cronExpr: string | null;
  runAt: string | null;
  timezone: string;
  prompt: string;
  targetMode: 'dedicated' | 'chat' | 'new_each_run';
  targetChatId: string | null;
  projectId: string | null;
  agentId: string | null;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: 'running' | 'completed' | 'failed' | 'busy_skipped' | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledJobRunInfo {
  id: string;
  jobId: string;
  chatId: string | null;
  triggerKind: 'scheduled' | 'manual';
  status: 'running' | 'completed' | 'failed' | 'busy_skipped';
  error: string | null;
  summary: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

export type HookEventName =
  | 'SessionStart'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop'
  | 'Notification';

export interface HookActionInfo {
  id?: string;
  type: 'command' | 'mcp';
  command?: string;
  server?: string;
  tool?: string;
  matcher?: string;
  timeoutMs?: number;
  enabled?: boolean;
}

export interface HooksConfigInfo {
  version: 1;
  maxConsecutiveBlocks?: number;
  hooks: Partial<Record<HookEventName, HookActionInfo[]>>;
}

export interface ProjectHooksInspectionInfo {
  path: string;
  exists: boolean;
  trusted: boolean;
  loaded: boolean;
  skippedUntrusted: boolean;
  hookCount: number;
  error?: string;
}

const HOOK_EVENTS: HookEventName[] = [
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'Notification',
];

function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleString();
}

function statusBadgeTone(status: ScheduledJobInfo['lastStatus']): string {
  if (status === 'completed') {
    return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  }
  if (status === 'failed') {
    return 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300';
  }
  if (status === 'running') {
    return 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300';
  }
  return 'border-agent-border bg-agent-muted text-agent-muted-foreground';
}

function statusLabel(status: ScheduledJobInfo['lastStatus']): string {
  switch (status) {
    case 'running':
      return t('Running');
    case 'completed':
      return t('Completed');
    case 'failed':
      return t('Failed');
    case 'busy_skipped':
      return t('Skipped (busy)');
    default:
      return t('Never run');
  }
}

export interface AutomationSettingsPanelProps {
  defaultProjectId?: string;
}

export function AutomationSettingsPanel({ defaultProjectId }: AutomationSettingsPanelProps = {}) {
  const [jobs, setJobs] = useState<ScheduledJobInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [jobName, setJobName] = useState('');
  const [scheduleKind, setScheduleKind] = useState<'cron' | 'once'>('cron');
  const [cronExpr, setCronExpr] = useState('0 9 * * 1-5');
  const [delayMinutes, setDelayMinutes] = useState('30');
  const [jobPrompt, setJobPrompt] = useState('');
  const [targetMode, setTargetMode] = useState<'dedicated' | 'new_each_run'>('dedicated');
  const [savingJob, setSavingJob] = useState(false);

  const [runningJobId, setRunningJobId] = useState<string | null>(null);
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [runsByJob, setRunsByJob] = useState<Record<string, ScheduledJobRunInfo[]>>({});

  const [hooksPath, setHooksPath] = useState('');
  const [hooksConfig, setHooksConfig] = useState<HooksConfigInfo>({ version: 1, hooks: {} });
  const [projectInspection, setProjectInspection] = useState<ProjectHooksInspectionInfo | null>(
    null,
  );
  const [trustingProject, setTrustingProject] = useState(false);
  const [hookFormOpen, setHookFormOpen] = useState(false);
  const [hookEvent, setHookEvent] = useState<HookEventName>('PostToolUse');
  const [hookType, setHookType] = useState<'command' | 'mcp'>('command');
  const [hookCommand, setHookCommand] = useState('');
  const [hookServer, setHookServer] = useState('');
  const [hookTool, setHookTool] = useState('');
  const [hookMatcher, setHookMatcher] = useState('');
  const [savingHooks, setSavingHooks] = useState(false);

  const fetchAll = useCallback(async () => {
    const bridge = getHostBridge();
    if (!bridge) return;
    setLoading(true);
    setError(null);
    try {
      const hooksQuery = defaultProjectId
        ? `?projectId=${encodeURIComponent(defaultProjectId)}`
        : '';
      const [schedRes, hooksRes] = await Promise.all([
        bridge.localBackend.request<{ jobs: ScheduledJobInfo[] }>({
          method: 'GET',
          path: '/api/v2/schedules',
        }),
        bridge.localBackend.request<{
          path: string;
          config: HooksConfigInfo;
          projectInspection: ProjectHooksInspectionInfo | null;
        }>({
          method: 'GET',
          path: `/api/v2/hooks${hooksQuery}`,
        }),
      ]);
      setJobs(schedRes.jobs ?? []);
      setHooksPath(hooksRes.path ?? '');
      setHooksConfig(hooksRes.config ?? { version: 1, hooks: {} });
      setProjectInspection(hooksRes.projectInspection ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [defaultProjectId]);

  useEffect(() => {
    if (!hasHostBridge()) return;
    void fetchAll();
  }, [fetchAll]);

  useEffect(() => {
    const bridge = getHostBridge();
    if (!bridge?.onPackEvent) return;
    return bridge.onPackEvent('schedule:updated', () => {
      void fetchAll();
    });
  }, [fetchAll]);

  const handleTrustProject = async () => {
    const bridge = getHostBridge();
    if (!bridge || !defaultProjectId) return;
    setTrustingProject(true);
    setError(null);
    try {
      await bridge.localBackend.request({
        method: 'PUT',
        path: `/api/v2/projects/${encodeURIComponent(defaultProjectId)}/trust`,
        body: { trusted: true },
      });
      await fetchAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTrustingProject(false);
    }
  };

  const loadRunsForJob = useCallback(async (jobId: string) => {
    const bridge = getHostBridge();
    if (!bridge) return;
    try {
      const res = await bridge.localBackend.request<{ runs: ScheduledJobRunInfo[] }>({
        method: 'GET',
        path: `/api/v2/schedules/${encodeURIComponent(jobId)}/runs?limit=15`,
      });
      setRunsByJob((prev) => ({ ...prev, [jobId]: res.runs ?? [] }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleToggleHistory = async (jobId: string) => {
    if (expandedJobId === jobId) {
      setExpandedJobId(null);
      return;
    }
    setExpandedJobId(jobId);
    await loadRunsForJob(jobId);
  };

  const handleCreateJob = async () => {
    const bridge = getHostBridge();
    if (!bridge) return;
    setSavingJob(true);
    setError(null);
    try {
      const mins = Math.max(1, Number(delayMinutes) || 30);
      await bridge.localBackend.request({
        method: 'POST',
        path: '/api/v2/schedules',
        body: {
          name: jobName.trim(),
          scheduleKind,
          ...(scheduleKind === 'cron'
            ? { cronExpr: cronExpr.trim() }
            : { delaySeconds: mins * 60 }),
          prompt: jobPrompt.trim(),
          targetMode,
          enabled: true,
        },
      });
      setJobName('');
      setJobPrompt('');
      setFormOpen(false);
      await fetchAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingJob(false);
    }
  };

  const handleToggleJobEnabled = async (job: ScheduledJobInfo) => {
    const bridge = getHostBridge();
    if (!bridge) return;
    setError(null);
    try {
      await bridge.localBackend.request({
        method: 'PATCH',
        path: `/api/v2/schedules/${encodeURIComponent(job.id)}`,
        body: { enabled: !job.enabled },
      });
      await fetchAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunNow = async (jobId: string) => {
    const bridge = getHostBridge();
    if (!bridge) return;
    setRunningJobId(jobId);
    setError(null);
    try {
      await bridge.localBackend.request({
        method: 'POST',
        path: `/api/v2/schedules/${encodeURIComponent(jobId)}/run`,
        body: {},
      });
      await fetchAll();
      if (expandedJobId === jobId) {
        await loadRunsForJob(jobId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningJobId(null);
    }
  };

  const handleDeleteJob = async (jobId: string) => {
    const bridge = getHostBridge();
    if (!bridge) return;
    setError(null);
    try {
      await bridge.localBackend.request({
        method: 'DELETE',
        path: `/api/v2/schedules/${encodeURIComponent(jobId)}`,
      });
      await fetchAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const saveHooksConfig = async (nextConfig: HooksConfigInfo) => {
    const bridge = getHostBridge();
    if (!bridge) return;
    setSavingHooks(true);
    setError(null);
    try {
      const res = await bridge.localBackend.request<{ config: HooksConfigInfo }>({
        method: 'PUT',
        path: '/api/v2/hooks',
        body: { config: nextConfig },
      });
      setHooksConfig(res.config ?? nextConfig);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingHooks(false);
    }
  };

  const handleAddHook = async () => {
    const action: HookActionInfo =
      hookType === 'command'
        ? {
            type: 'command',
            command: hookCommand.trim(),
            ...(hookMatcher.trim() ? { matcher: hookMatcher.trim() } : {}),
            enabled: true,
          }
        : {
            type: 'mcp',
            ...(hookServer.trim() ? { server: hookServer.trim() } : {}),
            tool: hookTool.trim(),
            ...(hookMatcher.trim() ? { matcher: hookMatcher.trim() } : {}),
            enabled: true,
          };

    const nextHooks = {
      ...hooksConfig.hooks,
      [hookEvent]: [...(hooksConfig.hooks[hookEvent] ?? []), action],
    };
    await saveHooksConfig({
      ...hooksConfig,
      version: 1,
      hooks: nextHooks,
    });
    setHookCommand('');
    setHookServer('');
    setHookTool('');
    setHookMatcher('');
    setHookFormOpen(false);
  };

  const handleDeleteHook = async (ev: HookEventName, index: number) => {
    const current = hooksConfig.hooks[ev] ?? [];
    const updated = current.filter((_, i) => i !== index);
    const nextHooks = { ...hooksConfig.hooks };
    if (updated.length > 0) {
      nextHooks[ev] = updated;
    } else {
      delete nextHooks[ev];
    }
    await saveHooksConfig({
      ...hooksConfig,
      version: 1,
      hooks: nextHooks,
    });
  };

  const allHookRows: Array<{ event: HookEventName; index: number; action: HookActionInfo }> = [];
  for (const ev of HOOK_EVENTS) {
    const list = hooksConfig.hooks[ev] ?? [];
    list.forEach((action, index) => {
      allHookRows.push({ event: ev, index, action });
    });
  }

  return (
    <div className="space-y-8" data-testid="automation-settings-panel">
      {error && (
        <div
          role="alert"
          className="rounded-agent-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
        >
          {error}
        </div>
      )}

      {/* ── Section 1: Persistent Cron & Delayed Schedules ── */}
      <section id="schedules" className="space-y-3" data-testid="schedules-settings-section">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-sm font-semibold text-agent-foreground">
              <LuClock className="h-4 w-4 text-agent-muted-foreground" />
              <span>{t('Scheduled tasks')}</span>
            </h2>
            <p className="mt-0.5 text-xs text-agent-muted-foreground">
              {t(
                'Run recurring Cron jobs or delayed one-time tasks in the background and save results to conversations.',
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="schedules-refresh"
              onClick={() => void fetchAll()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-agent-md border border-agent-border px-2.5 py-1.5 text-xs font-medium text-agent-foreground hover:bg-agent-muted disabled:opacity-50"
            >
              {loading ? (
                <LuLoaderCircle className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <LuRefreshCw className="h-3.5 w-3.5" />
              )}
              <span>{t('Refresh')}</span>
            </button>
            <button
              type="button"
              data-testid="schedules-add-toggle"
              onClick={() => setFormOpen((prev) => !prev)}
              className="inline-flex items-center gap-1.5 rounded-agent-md bg-agent-foreground px-3 py-1.5 text-xs font-medium text-agent-canvas hover:opacity-90"
            >
              <LuPlus className="h-3.5 w-3.5" />
              <span>{t('New scheduled task')}</span>
            </button>
          </div>
        </div>

        {formOpen && (
          <div
            className="space-y-3 rounded-agent-lg border border-agent-border bg-agent-muted/20 p-4"
            data-testid="schedule-create-form"
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-xs">
                <span className="font-medium text-agent-foreground">{t('Task name')}</span>
                <input
                  type="text"
                  data-testid="schedule-input-name"
                  value={jobName}
                  onChange={(e) => setJobName(e.target.value)}
                  placeholder={t('Morning repository digest')}
                  className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-1.5 text-xs text-agent-foreground"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="font-medium text-agent-foreground">{t('Schedule type')}</span>
                <select
                  data-testid="schedule-input-kind"
                  value={scheduleKind}
                  onChange={(e) => setScheduleKind(e.target.value as 'cron' | 'once')}
                  className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-1.5 text-xs text-agent-foreground"
                >
                  <option value="cron">{t('Recurring (Cron expression)')}</option>
                  <option value="once">{t('One-time delay')}</option>
                </select>
              </label>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              {scheduleKind === 'cron' ? (
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-agent-foreground">
                    {t('Cron expression (5 fields)')}
                  </span>
                  <input
                    type="text"
                    data-testid="schedule-input-cron"
                    value={cronExpr}
                    onChange={(e) => setCronExpr(e.target.value)}
                    placeholder="0 9 * * 1-5"
                    className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-1.5 font-mono text-xs text-agent-foreground"
                  />
                </label>
              ) : (
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-agent-foreground">
                    {t('Delay (minutes from now)')}
                  </span>
                  <input
                    type="number"
                    min={1}
                    data-testid="schedule-input-delay"
                    value={delayMinutes}
                    onChange={(e) => setDelayMinutes(e.target.value)}
                    className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-1.5 text-xs text-agent-foreground"
                  />
                </label>
              )}

              <label className="space-y-1 text-xs">
                <span className="font-medium text-agent-foreground">{t('Conversation target')}</span>
                <select
                  data-testid="schedule-input-target"
                  value={targetMode}
                  onChange={(e) => setTargetMode(e.target.value as 'dedicated' | 'new_each_run')}
                  className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-1.5 text-xs text-agent-foreground"
                >
                  <option value="dedicated">{t('Reuse dedicated conversation')}</option>
                  <option value="new_each_run">{t('Create new conversation each run')}</option>
                </select>
              </label>
            </div>

            <label className="block space-y-1 text-xs">
              <span className="font-medium text-agent-foreground">{t('Agent prompt')}</span>
              <textarea
                rows={3}
                data-testid="schedule-input-prompt"
                value={jobPrompt}
                onChange={(e) => setJobPrompt(e.target.value)}
                placeholder={t('Summarize open tasks and write a daily status report.')}
                className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-1.5 text-xs text-agent-foreground"
              />
            </label>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="rounded-agent-md border border-agent-border px-3 py-1.5 text-xs text-agent-foreground hover:bg-agent-muted"
              >
                {t('Cancel')}
              </button>
              <button
                type="button"
                data-testid="schedule-submit"
                disabled={savingJob || !jobName.trim() || !jobPrompt.trim()}
                onClick={() => void handleCreateJob()}
                className="rounded-agent-md bg-agent-foreground px-3 py-1.5 text-xs font-medium text-agent-canvas hover:opacity-90 disabled:opacity-50"
              >
                {savingJob ? t('Saving…') : t('Create task')}
              </button>
            </div>
          </div>
        )}

        {jobs.length === 0 ? (
          <div
            className="rounded-agent-lg border border-dashed border-agent-border px-4 py-6 text-center text-xs text-agent-muted-foreground"
            data-testid="schedules-empty"
          >
            {t('No scheduled tasks configured yet.')}
          </div>
        ) : (
          <div className="space-y-2">
            {jobs.map((job) => {
              const expanded = expandedJobId === job.id;
              const runs = runsByJob[job.id] ?? [];
              const running = runningJobId === job.id || job.lastStatus === 'running';
              return (
                <div
                  key={job.id}
                  data-testid={`schedule-row-${job.id}`}
                  className="rounded-agent-lg border border-agent-border bg-agent-canvas p-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-agent-foreground">
                          {job.name}
                        </span>
                        <span className="rounded bg-agent-muted px-1.5 py-0.5 font-mono text-[0.6875rem] text-agent-muted-foreground">
                          {job.scheduleKind === 'cron' ? job.cronExpr : t('One-time')}
                        </span>
                        <span
                          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[0.6875rem] font-medium ${statusBadgeTone(job.lastStatus)}`}
                        >
                          {statusLabel(job.lastStatus)}
                        </span>
                      </div>
                      <p className="line-clamp-2 text-xs text-agent-muted-foreground">
                        {job.prompt}
                      </p>
                      <div className="flex flex-wrap items-center gap-3 text-[0.6875rem] text-agent-muted-foreground">
                        <span>
                          {t('Next run: {time}', { time: formatDateTime(job.nextRunAt) })}
                        </span>
                        {job.lastRunAt && (
                          <span>
                            {t('Last run: {time}', { time: formatDateTime(job.lastRunAt) })}
                          </span>
                        )}
                      </div>
                      {job.lastError && (
                        <p className="text-[0.6875rem] text-rose-600 dark:text-rose-400">
                          {job.lastError}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-testid={`schedule-toggle-${job.id}`}
                        onClick={() => void handleToggleJobEnabled(job)}
                        title={job.enabled ? t('Disable schedule') : t('Enable schedule')}
                        className="inline-flex items-center gap-1 rounded-agent-md border border-agent-border px-2 py-1 text-xs text-agent-foreground hover:bg-agent-muted"
                      >
                        {job.enabled ? (
                          <LuToggleRight className="h-4 w-4 text-emerald-600" />
                        ) : (
                          <LuToggleLeft className="h-4 w-4 text-agent-muted-foreground" />
                        )}
                        <span>{job.enabled ? t('Enabled') : t('Paused')}</span>
                      </button>

                      <button
                        type="button"
                        data-testid={`schedule-run-now-${job.id}`}
                        disabled={running}
                        onClick={() => void handleRunNow(job.id)}
                        className="inline-flex items-center gap-1 rounded-agent-md border border-agent-border px-2 py-1 text-xs text-agent-foreground hover:bg-agent-muted disabled:opacity-50"
                      >
                        {running ? (
                          <LuLoaderCircle className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <LuPlay className="h-3.5 w-3.5" />
                        )}
                        <span>{t('Run now')}</span>
                      </button>

                      <button
                        type="button"
                        data-testid={`schedule-history-toggle-${job.id}`}
                        onClick={() => void handleToggleHistory(job.id)}
                        className="inline-flex items-center gap-1 rounded-agent-md border border-agent-border px-2 py-1 text-xs text-agent-muted-foreground hover:bg-agent-muted hover:text-agent-foreground"
                      >
                        {expanded ? (
                          <LuChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <LuChevronRight className="h-3.5 w-3.5" />
                        )}
                        <span>{t('History')}</span>
                      </button>

                      <button
                        type="button"
                        data-testid={`schedule-delete-${job.id}`}
                        onClick={() => void handleDeleteJob(job.id)}
                        aria-label={t('Delete schedule')}
                        className="inline-flex items-center justify-center rounded-agent-md p-1.5 text-agent-muted-foreground hover:bg-rose-500/10 hover:text-rose-600"
                      >
                        <LuTrash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {expanded && (
                    <div
                      className="mt-3 border-t border-agent-border/60 pt-2.5"
                      data-testid={`schedule-runs-${job.id}`}
                    >
                      {runs.length === 0 ? (
                        <p className="text-[0.6875rem] text-agent-muted-foreground">
                          {t('No execution history yet.')}
                        </p>
                      ) : (
                        <div className="space-y-1.5">
                          {runs.map((run) => (
                            <div
                              key={run.id}
                              className="flex flex-wrap items-start justify-between gap-2 rounded-agent-md bg-agent-muted/40 px-2.5 py-1.5 text-[0.6875rem]"
                            >
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="flex items-center gap-2">
                                  <span className="font-medium text-agent-foreground">
                                    {statusLabel(run.status)}
                                  </span>
                                  <span className="text-agent-muted-foreground">
                                    {formatDateTime(run.startedAt)}
                                  </span>
                                  {run.durationMs != null && (
                                    <span className="font-mono text-agent-muted-foreground">
                                      {`${(run.durationMs / 1000).toFixed(1)}s`}
                                    </span>
                                  )}
                                </div>
                                {run.error ? (
                                  <p className="text-rose-600 dark:text-rose-400">{run.error}</p>
                                ) : run.summary ? (
                                  <p className="line-clamp-1 text-agent-muted-foreground">
                                    {run.summary}
                                  </p>
                                ) : null}
                              </div>
                              {run.chatId && (
                                <Link
                                  to={`/agent/${encodeURIComponent(run.chatId)}`}
                                  className="shrink-0 font-medium text-agent-foreground underline"
                                >
                                  {t('Open chat')}
                                </Link>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* ── Section 2: Declarative Lifecycle Hooks ── */}
      <section
        id="hooks"
        className="space-y-3 border-t border-agent-border/60 pt-6"
        data-testid="hooks-settings-section"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-sm font-semibold text-agent-foreground">
              <LuWebhook className="h-4 w-4 text-agent-muted-foreground" />
              <span>{t('Lifecycle hooks')}</span>
            </h2>
            <p className="mt-0.5 text-xs text-agent-muted-foreground">
              {t(
                'Run shell commands or MCP tools on SessionStart, PreToolUse, PostToolUse, Stop, and Notification events.',
              )}
            </p>
            {hooksPath && (
              <p className="mt-0.5 font-mono text-[0.6875rem] text-agent-muted-foreground">
                {hooksPath}
              </p>
            )}
          </div>
          <button
            type="button"
            data-testid="hooks-add-toggle"
            onClick={() => setHookFormOpen((prev) => !prev)}
            className="inline-flex items-center gap-1.5 rounded-agent-md border border-agent-border bg-agent-canvas px-3 py-1.5 text-xs font-medium text-agent-foreground hover:bg-agent-muted"
          >
            <LuPlus className="h-3.5 w-3.5" />
            <span>{t('Add hook')}</span>
          </button>
        </div>

        {projectInspection?.skippedUntrusted && (
          <div
            data-testid="hooks-untrusted-project-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-agent-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
          >
            <span>
              {t(
                'Project hooks were found in .steerable/hooks.json but skipped because that project is not marked as trusted.',
              )}
            </span>
            {defaultProjectId && (
              <button
                type="button"
                data-testid="hooks-trust-project-btn"
                disabled={trustingProject}
                onClick={() => void handleTrustProject()}
                className="rounded-agent-md border border-amber-500/40 bg-amber-500/20 px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-500/30 disabled:opacity-50 dark:text-amber-100"
              >
                {trustingProject ? t('Saving…') : t('Trust project')}
              </button>
            )}
          </div>
        )}
        {projectInspection?.loaded && projectInspection.hookCount > 0 && (
          <div
            data-testid="hooks-trusted-project-banner"
            className="rounded-agent-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200"
          >
            {t('Loaded {count} project hook(s) from {path}.', {
              count: String(projectInspection.hookCount),
              path: projectInspection.path,
            })}
          </div>
        )}

        {hookFormOpen && (
          <div
            className="space-y-3 rounded-agent-lg border border-agent-border bg-agent-muted/20 p-4"
            data-testid="hook-create-form"
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="space-y-1 text-xs">
                <span className="font-medium text-agent-foreground">{t('Lifecycle event')}</span>
                <select
                  data-testid="hook-input-event"
                  value={hookEvent}
                  onChange={(e) => setHookEvent(e.target.value as HookEventName)}
                  className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-1.5 text-xs text-agent-foreground"
                >
                  {HOOK_EVENTS.map((ev) => (
                    <option key={ev} value={ev}>
                      {ev}
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="font-medium text-agent-foreground">{t('Action type')}</span>
                <select
                  data-testid="hook-input-type"
                  value={hookType}
                  onChange={(e) => setHookType(e.target.value as 'command' | 'mcp')}
                  className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-1.5 text-xs text-agent-foreground"
                >
                  <option value="command">{t('Shell command')}</option>
                  <option value="mcp">{t('MCP tool')}</option>
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="font-medium text-agent-foreground">
                  {t('Tool matcher (optional)')}
                </span>
                <input
                  type="text"
                  data-testid="hook-input-matcher"
                  value={hookMatcher}
                  onChange={(e) => setHookMatcher(e.target.value)}
                  placeholder="local_write_file|local_edit_file"
                  className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-1.5 font-mono text-xs text-agent-foreground"
                />
              </label>
            </div>

            {hookType === 'command' ? (
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-agent-foreground">{t('Shell command')}</span>
                <input
                  type="text"
                  data-testid="hook-input-command"
                  value={hookCommand}
                  onChange={(e) => setHookCommand(e.target.value)}
                  placeholder="npx prettier --check ."
                  className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-1.5 font-mono text-xs text-agent-foreground"
                />
              </label>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-agent-foreground">{t('MCP server')}</span>
                  <input
                    type="text"
                    data-testid="hook-input-server"
                    value={hookServer}
                    onChange={(e) => setHookServer(e.target.value)}
                    placeholder="notifier"
                    className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-1.5 font-mono text-xs text-agent-foreground"
                  />
                </label>
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-agent-foreground">{t('MCP tool name')}</span>
                  <input
                    type="text"
                    data-testid="hook-input-tool"
                    value={hookTool}
                    onChange={(e) => setHookTool(e.target.value)}
                    placeholder="send_webhook"
                    className="w-full rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-1.5 font-mono text-xs text-agent-foreground"
                  />
                </label>
              </div>
            )}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setHookFormOpen(false)}
                className="rounded-agent-md border border-agent-border px-3 py-1.5 text-xs text-agent-foreground hover:bg-agent-muted"
              >
                {t('Cancel')}
              </button>
              <button
                type="button"
                data-testid="hook-submit"
                disabled={
                  savingHooks ||
                  (hookType === 'command' ? !hookCommand.trim() : !hookTool.trim())
                }
                onClick={() => void handleAddHook()}
                className="rounded-agent-md bg-agent-foreground px-3 py-1.5 text-xs font-medium text-agent-canvas hover:opacity-90 disabled:opacity-50"
              >
                {savingHooks ? t('Saving…') : t('Save hook')}
              </button>
            </div>
          </div>
        )}

        {allHookRows.length === 0 ? (
          <div
            className="rounded-agent-lg border border-dashed border-agent-border px-4 py-6 text-center text-xs text-agent-muted-foreground"
            data-testid="hooks-empty"
          >
            {t('No user lifecycle hooks configured.')}
          </div>
        ) : (
          <div className="space-y-2">
            {allHookRows.map(({ event: ev, index, action }) => (
              <div
                key={`${ev}-${action.id ?? index}`}
                data-testid={`hook-row-${ev}-${index}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-agent-lg border border-agent-border bg-agent-canvas px-3 py-2"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="rounded bg-agent-muted px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold text-agent-foreground">
                      {ev}
                    </span>
                    {action.matcher && (
                      <span className="font-mono text-[0.6875rem] text-agent-muted-foreground">
                        {action.matcher}
                      </span>
                    )}
                    <span className="text-[0.6875rem] text-agent-muted-foreground">
                      {action.type === 'mcp' ? t('MCP tool') : t('Shell command')}
                    </span>
                  </div>
                  <p className="truncate font-mono text-xs text-agent-foreground">
                    {action.type === 'command'
                      ? action.command
                      : action.server
                        ? `${action.server} / ${action.tool}`
                        : action.tool}
                  </p>
                </div>
                <button
                  type="button"
                  data-testid={`hook-delete-${ev}-${index}`}
                  onClick={() => void handleDeleteHook(ev, index)}
                  aria-label={t('Delete hook')}
                  className="inline-flex items-center justify-center rounded-agent-md p-1.5 text-agent-muted-foreground hover:bg-rose-500/10 hover:text-rose-600"
                >
                  <LuTrash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

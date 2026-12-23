import type { HookRunner } from '../hooks/runner.js';
import {
  tryAcquireScheduleJobLease,
  tryAcquireSchedulerLease,
} from '../storage/process-locks.js';
import type { ScopedStore } from '../storage/scoped-store.js';
import type { HeldWriteLease } from '../storage/write-lease.js';
import {
  defaultLocalTimezone,
  nextCronOccurrence,
  parseCronExpression,
  validateTimezone,
} from './cron.js';
import type {
  CreateScheduledJobInput,
  ScheduledJobRecord,
  ScheduledJobRunRecord,
  ScheduleRunStatus,
  SchedulerScopedStore,
  ScheduleTriggerKind,
  UpdateScheduledJobInput,
} from './types.js';

const MAX_TIMER_SLICE_MS = 30_000;
const MIN_TIMER_DELAY_MS = 50;

export interface SchedulerWakeInput {
  trigger: 'schedule';
  message: string;
  sourceId: string;
}

export interface SchedulerWakeOutcome {
  started: boolean;
  reason?: 'busy' | 'failed';
  status: number;
}

export interface SchedulerServiceDeps {
  store: () => ScopedStore;
  wakeChat: (chatId: string, input: SchedulerWakeInput) => Promise<SchedulerWakeOutcome>;
  /** User-data directory used to coordinate cross-process scheduler leader & per-job locks. */
  lockDir?: string;
  broadcast?: (channel: string, payload: unknown) => void;
  hookRunner?: HookRunner;
  now?: () => Date;
  onLog?: (line: string) => void;
}

function requireSchedulerStore(store: ScopedStore): ScopedStore & SchedulerScopedStore {
  if (
    typeof store.listScheduledJobs !== 'function' ||
    typeof store.getScheduledJob !== 'function' ||
    typeof store.createScheduledJob !== 'function' ||
    typeof store.updateScheduledJob !== 'function' ||
    typeof store.deleteScheduledJob !== 'function' ||
    typeof store.createScheduledJobRun !== 'function' ||
    typeof store.finishScheduledJobRun !== 'function' ||
    typeof store.listScheduledJobRuns !== 'function' ||
    typeof store.failRunningScheduledJobRuns !== 'function'
  ) {
    throw new Error('[scheduler] active storage driver does not support scheduled_jobs');
  }
  return store as ScopedStore & SchedulerScopedStore;
}

export function computeNextRunAt(
  input: {
    scheduleKind: 'cron' | 'once';
    cronExpr: string | null;
    runAt: string | null;
    timezone: string;
    enabled: boolean;
  },
  now: Date,
): string | null {
  if (!input.enabled) return null;
  if (input.scheduleKind === 'once') {
    if (!input.runAt) throw new Error('One-time schedule requires runAt timestamp');
    const dt = new Date(input.runAt);
    if (Number.isNaN(dt.getTime())) {
      throw new Error(`Invalid runAt timestamp: "${input.runAt}"`);
    }
    return dt.toISOString();
  }
  if (!input.cronExpr) {
    throw new Error('Cron schedule requires cronExpr');
  }
  const next = nextCronOccurrence(input.cronExpr, now, input.timezone);
  if (!next) {
    throw new Error(`Cron expression "${input.cronExpr}" has no valid occurrence within 4 years`);
  }
  return next.toISOString();
}

export class SchedulerService {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private ticking = false;
  private leaderLease: HeldWriteLease | null = null;
  private readonly runningJobIds = new Set<string>();
  private readonly activeExecutions = new Set<Promise<unknown>>();

  constructor(private readonly deps: SchedulerServiceDeps) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private store(): ScopedStore & SchedulerScopedStore {
    return requireSchedulerStore(this.deps.store());
  }

  private ensureLeader(): boolean {
    if (!this.deps.lockDir) return true;
    if (this.leaderLease) return true;
    try {
      this.leaderLease = tryAcquireSchedulerLease(this.deps.lockDir);
    } catch (err) {
      this.deps.onLog?.(
        `[scheduler] leader lock warning: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
    return this.leaderLease !== null;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (this.ensureLeader()) {
      try {
        const store = this.store();
        const swept = await store.failRunningScheduledJobRuns('interrupted by host restart');
        if (swept > 0) {
          this.deps.onLog?.(`[scheduler] swept ${swept} interrupted scheduled job run(s)`);
        }
        const jobs = await store.listScheduledJobs();
        const now = this.now();
        for (const job of jobs) {
          if (job.enabled && !job.nextRunAt && job.scheduleKind === 'cron' && job.cronExpr) {
            const next = nextCronOccurrence(job.cronExpr, now, job.timezone);
            await store.updateScheduledJob(job.id, {
              nextRunAt: next ? next.toISOString() : null,
            });
          }
        }
      } catch (err) {
        this.deps.onLog?.(
          `[scheduler] startup sweep warning: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.armTimer(MIN_TIMER_DELAY_MS);
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.activeExecutions.size > 0) {
      await Promise.allSettled([...this.activeExecutions]);
    }
    this.leaderLease?.release();
    this.leaderLease = null;
  }

  private armTimer(delayMs: number): void {
    if (!this.started) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const clamped = Math.max(MIN_TIMER_DELAY_MS, Math.min(MAX_TIMER_SLICE_MS, delayMs));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, clamped);
    this.timer.unref?.();
  }

  async tick(): Promise<void> {
    if (!this.started || this.ticking) return;
    if (!this.ensureLeader()) {
      this.armTimer(MAX_TIMER_SLICE_MS);
      return;
    }
    this.ticking = true;
    let nextDelayMs = MAX_TIMER_SLICE_MS;
    try {
      const store = this.store();
      const jobs = await store.listScheduledJobs();
      const now = this.now();
      const nowMs = now.getTime();
      let earliestFutureMs: number | null = null;

      for (const job of jobs) {
        if (!job.enabled || !job.nextRunAt) continue;
        const dueMs = new Date(job.nextRunAt).getTime();
        if (Number.isNaN(dueMs)) continue;
        if (dueMs <= nowMs) {
          if (!this.runningJobIds.has(job.id)) {
            this.launchExecution(job.id, 'scheduled');
          }
        } else if (earliestFutureMs === null || dueMs < earliestFutureMs) {
          earliestFutureMs = dueMs;
        }
      }

      if (earliestFutureMs !== null) {
        nextDelayMs = Math.max(MIN_TIMER_DELAY_MS, earliestFutureMs - this.now().getTime());
      }
    } catch (err) {
      this.deps.onLog?.(
        `[scheduler] tick error: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.ticking = false;
      this.armTimer(nextDelayMs);
    }
  }

  private launchExecution(jobId: string, triggerKind: ScheduleTriggerKind): Promise<ScheduledJobRunRecord> {
    const p = this.executeJob(jobId, triggerKind).finally(() => {
      this.activeExecutions.delete(p);
      if (this.started) {
        this.armTimer(MIN_TIMER_DELAY_MS);
      }
    });
    this.activeExecutions.add(p);
    return p;
  }

  async listJobs(): Promise<ScheduledJobRecord[]> {
    return this.store().listScheduledJobs();
  }

  async getJob(jobId: string): Promise<ScheduledJobRecord | null> {
    return this.store().getScheduledJob(jobId);
  }

  async listRuns(jobId: string, limit = 20): Promise<ScheduledJobRunRecord[]> {
    return this.store().listScheduledJobRuns(jobId, limit);
  }

  async createJob(
    raw: Omit<CreateScheduledJobInput, 'nextRunAt'> & { delaySeconds?: number },
  ): Promise<ScheduledJobRecord> {
    const name = raw.name.trim();
    if (!name) throw new Error('Schedule name cannot be empty');
    const prompt = raw.prompt.trim();
    if (!prompt) throw new Error('Schedule prompt cannot be empty');
    const scheduleKind = raw.scheduleKind === 'once' ? 'once' : 'cron';
    const timezone = validateTimezone(raw.timezone ?? defaultLocalTimezone());
    const enabled = raw.enabled !== false;
    const now = this.now();

    let cronExpr: string | null = null;
    let runAt: string | null = null;
    if (scheduleKind === 'cron') {
      if (!raw.cronExpr?.trim()) throw new Error('Cron expression is required');
      cronExpr = parseCronExpression(raw.cronExpr).normalized;
    } else if (typeof raw.delaySeconds === 'number' && Number.isFinite(raw.delaySeconds)) {
      if (raw.delaySeconds <= 0) throw new Error('delaySeconds must be positive');
      runAt = new Date(now.getTime() + Math.floor(raw.delaySeconds * 1_000)).toISOString();
    } else if (raw.runAt?.trim()) {
      const parsedDate = new Date(raw.runAt.trim());
      if (Number.isNaN(parsedDate.getTime())) {
        throw new Error(`Invalid runAt timestamp: "${raw.runAt}"`);
      }
      runAt = parsedDate.toISOString();
    } else {
      throw new Error('One-time schedule requires runAt or delaySeconds');
    }

    const targetMode =
      raw.targetMode === 'chat' || raw.targetMode === 'new_each_run'
        ? raw.targetMode
        : 'dedicated';
    const targetChatId = raw.targetChatId?.trim() || null;
    if (targetMode === 'chat' && !targetChatId) {
      throw new Error('targetChatId is required when targetMode is "chat"');
    }

    const nextRunAt = computeNextRunAt(
      { scheduleKind, cronExpr, runAt, timezone, enabled },
      now,
    );

    const created = await this.store().createScheduledJob({
      name,
      scheduleKind,
      cronExpr,
      runAt,
      timezone,
      prompt,
      targetMode,
      targetChatId,
      projectId: raw.projectId?.trim() || null,
      agentId: raw.agentId?.trim() || null,
      enabled,
      nextRunAt,
    });
    this.deps.broadcast?.('schedule:updated', { jobId: created.id });
    if (this.started) this.armTimer(MIN_TIMER_DELAY_MS);
    return created;
  }

  async updateJob(
    jobId: string,
    patch: UpdateScheduledJobInput & { delaySeconds?: number },
  ): Promise<ScheduledJobRecord | null> {
    const store = this.store();
    const existing = await store.getScheduledJob(jobId);
    if (!existing) return null;

    const name = patch.name !== undefined ? patch.name.trim() : existing.name;
    if (!name) throw new Error('Schedule name cannot be empty');
    const prompt = patch.prompt !== undefined ? patch.prompt.trim() : existing.prompt;
    if (!prompt) throw new Error('Schedule prompt cannot be empty');
    const scheduleKind = patch.scheduleKind ?? existing.scheduleKind;
    const timezone = validateTimezone(patch.timezone ?? existing.timezone);
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;
    const now = this.now();

    let cronExpr = patch.cronExpr !== undefined ? patch.cronExpr : existing.cronExpr;
    let runAt = patch.runAt !== undefined ? patch.runAt : existing.runAt;

    if (scheduleKind === 'cron') {
      if (!cronExpr?.trim()) throw new Error('Cron expression is required');
      cronExpr = parseCronExpression(cronExpr).normalized;
      runAt = null;
    } else {
      cronExpr = null;
      if (typeof patch.delaySeconds === 'number' && Number.isFinite(patch.delaySeconds)) {
        if (patch.delaySeconds <= 0) throw new Error('delaySeconds must be positive');
        runAt = new Date(now.getTime() + Math.floor(patch.delaySeconds * 1_000)).toISOString();
      } else if (runAt?.trim()) {
        const dt = new Date(runAt.trim());
        if (Number.isNaN(dt.getTime())) throw new Error(`Invalid runAt timestamp: "${runAt}"`);
        runAt = dt.toISOString();
      } else {
        throw new Error('One-time schedule requires runAt or delaySeconds');
      }
    }

    const targetMode = patch.targetMode ?? existing.targetMode;
    const targetChatId =
      patch.targetChatId !== undefined
        ? patch.targetChatId?.trim() || null
        : existing.targetChatId;
    if (targetMode === 'chat' && !targetChatId) {
      throw new Error('targetChatId is required when targetMode is "chat"');
    }

    const nextRunAt = computeNextRunAt(
      { scheduleKind, cronExpr, runAt, timezone, enabled },
      now,
    );

    const updated = await store.updateScheduledJob(jobId, {
      name,
      scheduleKind,
      cronExpr,
      runAt,
      timezone,
      prompt,
      targetMode,
      targetChatId,
      ...(patch.projectId !== undefined ? { projectId: patch.projectId?.trim() || null } : {}),
      ...(patch.agentId !== undefined ? { agentId: patch.agentId?.trim() || null } : {}),
      enabled,
      nextRunAt,
    });
    if (updated) {
      this.deps.broadcast?.('schedule:updated', { jobId: updated.id });
      if (this.started) this.armTimer(MIN_TIMER_DELAY_MS);
    }
    return updated;
  }

  async deleteJob(jobId: string): Promise<boolean> {
    const ok = await this.store().deleteScheduledJob(jobId);
    if (ok) {
      this.deps.broadcast?.('schedule:updated', { jobId, deleted: true });
    }
    return ok;
  }

  async runJobNow(jobId: string): Promise<ScheduledJobRunRecord> {
    const job = await this.store().getScheduledJob(jobId);
    if (!job) throw new Error(`Scheduled job not found: ${jobId}`);
    if (this.runningJobIds.has(jobId)) {
      throw new Error(`Scheduled job "${job.name}" is already running`);
    }
    return this.launchExecution(jobId, 'manual');
  }

  private async resolveExecutionChatId(
    store: ScopedStore & SchedulerScopedStore,
    job: ScheduledJobRecord,
  ): Promise<string> {
    if (job.targetMode === 'chat' && job.targetChatId) {
      const existing = await store.getChat(job.targetChatId);
      if (existing) return existing.id;
      const recreated = await store.createChatWithId(
        job.targetChatId,
        job.name,
        job.agentId,
        job.projectId,
      );
      await store.updateChat(recreated.id, { titleSource: 'user' });
      this.deps.broadcast?.('chat-created', { chatId: recreated.id, agentId: job.agentId });
      return recreated.id;
    }

    if (job.targetMode === 'new_each_run') {
      const stamp = this.now().toISOString().slice(0, 16).replace('T', ' ');
      const chat = await store.createChat(`${job.name} · ${stamp}`, job.agentId, job.projectId);
      await store.updateChat(chat.id, { titleSource: 'user' });
      this.deps.broadcast?.('chat-created', { chatId: chat.id, agentId: job.agentId });
      return chat.id;
    }

    // Default 'dedicated': reuse dedicated chat across runs, creating it on first run.
    if (job.targetChatId) {
      const existing = await store.getChat(job.targetChatId);
      if (existing) return existing.id;
    }
    const created = await store.createChat(job.name, job.agentId, job.projectId);
    await store.updateChat(created.id, { titleSource: 'user' });
    await store.updateScheduledJob(job.id, { targetChatId: created.id });
    this.deps.broadcast?.('chat-created', { chatId: created.id, agentId: job.agentId });
    return created.id;
  }

  private async executeJob(
    jobId: string,
    triggerKind: ScheduleTriggerKind,
  ): Promise<ScheduledJobRunRecord> {
    const store = this.store();
    const job = await store.getScheduledJob(jobId);
    if (!job) throw new Error(`Scheduled job not found: ${jobId}`);

    let jobLease: HeldWriteLease | null = null;
    if (this.deps.lockDir) {
      jobLease = tryAcquireScheduleJobLease(this.deps.lockDir, jobId);
      if (!jobLease) {
        throw new Error(`Scheduled job "${job.name}" is already running`);
      }
    }

    this.runningJobIds.add(jobId);
    try {
      return await this.executeJobLocked(store, job, triggerKind);
    } finally {
      this.runningJobIds.delete(jobId);
      jobLease?.release();
    }
  }

  private async executeJobLocked(
    store: ScopedStore & SchedulerScopedStore,
    job: ScheduledJobRecord,
    triggerKind: ScheduleTriggerKind,
  ): Promise<ScheduledJobRunRecord> {
    const startedDate = this.now();
    const startedAt = startedDate.toISOString();

    // Advance recurrence schedule before running the headless turn so slow turns don't re-fire.
    let postAdvanceEnabled = job.enabled;
    let postAdvanceNextRunAt = job.nextRunAt;
    if (triggerKind === 'scheduled') {
      if (job.scheduleKind === 'once') {
        postAdvanceEnabled = false;
        postAdvanceNextRunAt = null;
      } else if (job.cronExpr && job.enabled) {
        const next = nextCronOccurrence(job.cronExpr, startedDate, job.timezone);
        postAdvanceNextRunAt = next ? next.toISOString() : null;
      }
    }

    let chatId: string | null = null;
    const run = await store.createScheduledJobRun({
      jobId: job.id,
      chatId: job.targetChatId,
      triggerKind,
      startedAt,
    });
    await store.updateScheduledJob(job.id, {
      enabled: postAdvanceEnabled,
      nextRunAt: postAdvanceNextRunAt,
      lastRunAt: startedAt,
      lastStatus: 'running',
      lastError: null,
    });
    this.deps.broadcast?.('schedule:updated', { jobId: job.id, runId: run.id, status: 'running' });

    let finalStatus: Exclude<ScheduleRunStatus, 'running'> = 'completed';
    let errorMsg: string | null = null;
    let summary: string | null = null;

    try {
      chatId = await this.resolveExecutionChatId(store, job);
      const outcome = await this.deps.wakeChat(chatId, {
        trigger: 'schedule',
        message: job.prompt,
        sourceId: job.id,
      });

      if (!outcome.started) {
        finalStatus = outcome.reason === 'busy' ? 'busy_skipped' : 'failed';
        errorMsg =
          outcome.reason === 'busy'
            ? 'Target conversation was busy running another turn'
            : `Headless turn failed with HTTP ${outcome.status}`;
      } else {
        const msgs = await store.listMessages(chatId);
        const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
        if (lastAssistant) {
          summary = lastAssistant.content.replace(/\s+/g, ' ').trim().slice(0, 280) || null;
          if (lastAssistant.messageMetadata) {
            try {
              const meta = JSON.parse(lastAssistant.messageMetadata) as {
                completionStatus?: string;
                completionReason?: string;
              };
              if (meta.completionStatus === 'failed') {
                finalStatus = 'failed';
                errorMsg = meta.completionReason || 'Turn failed';
              }
            } catch {
              // Ignore malformed metadata JSON.
            }
          }
        }
      }
    } catch (err) {
      finalStatus = 'failed';
      errorMsg = err instanceof Error ? err.message : String(err);
    }

    const finishedDate = this.now();
    const durationMs = Math.max(0, finishedDate.getTime() - startedDate.getTime());
    const finishedRun =
      (await store.finishScheduledJobRun(run.id, {
        chatId,
        status: finalStatus,
        error: errorMsg,
        summary,
        finishedAt: finishedDate.toISOString(),
        durationMs,
      })) ?? {
        ...run,
        chatId,
        status: finalStatus,
        error: errorMsg,
        summary,
        finishedAt: finishedDate.toISOString(),
        durationMs,
      };

    await store.updateScheduledJob(job.id, {
      lastStatus: finalStatus,
      lastError: errorMsg,
    });

    const notificationPayload = {
      jobId: job.id,
      jobName: job.name,
      runId: finishedRun.id,
      chatId,
      status: finalStatus,
      summary,
      error: errorMsg,
    };
    this.deps.broadcast?.('schedule:updated', notificationPayload);
    this.deps.broadcast?.('schedule:notification', notificationPayload);

    if (this.deps.hookRunner) {
      void this.deps.hookRunner
        .runNotification({
          ...(chatId ? { chatId } : {}),
          kind: finalStatus === 'completed' ? 'schedule_completed' : 'schedule_failed',
          title: job.name,
          message: errorMsg ?? summary ?? finalStatus,
          sourceId: job.id,
        })
        .catch(() => {});
    }

    return finishedRun;
  }
}

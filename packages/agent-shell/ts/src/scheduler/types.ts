/**
 * Persistent Cron & Delayed Task Scheduler types (Phase 23B R6.2).
 */

export type ScheduleKind = 'cron' | 'once';
export type ScheduleTargetMode = 'dedicated' | 'chat' | 'new_each_run';
export type ScheduleRunStatus = 'running' | 'completed' | 'failed' | 'busy_skipped';
export type ScheduleTriggerKind = 'scheduled' | 'manual';

export interface ScheduledJobRecord {
  id: string;
  name: string;
  scheduleKind: ScheduleKind;
  cronExpr: string | null;
  runAt: string | null;
  timezone: string;
  prompt: string;
  targetMode: ScheduleTargetMode;
  targetChatId: string | null;
  projectId: string | null;
  agentId: string | null;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: ScheduleRunStatus | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledJobRunRecord {
  id: string;
  jobId: string;
  chatId: string | null;
  triggerKind: ScheduleTriggerKind;
  status: ScheduleRunStatus;
  error: string | null;
  summary: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface CreateScheduledJobInput {
  name: string;
  scheduleKind: ScheduleKind;
  cronExpr?: string | null;
  runAt?: string | null;
  timezone?: string;
  prompt: string;
  targetMode?: ScheduleTargetMode;
  targetChatId?: string | null;
  projectId?: string | null;
  agentId?: string | null;
  enabled?: boolean;
  nextRunAt?: string | null;
}

export interface UpdateScheduledJobInput {
  name?: string;
  scheduleKind?: ScheduleKind;
  cronExpr?: string | null;
  runAt?: string | null;
  timezone?: string;
  prompt?: string;
  targetMode?: ScheduleTargetMode;
  targetChatId?: string | null;
  projectId?: string | null;
  agentId?: string | null;
  enabled?: boolean;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  lastStatus?: ScheduleRunStatus | null;
  lastError?: string | null;
}

export interface SchedulerScopedStore {
  listScheduledJobs(): Promise<ScheduledJobRecord[]>;
  getScheduledJob(jobId: string): Promise<ScheduledJobRecord | null>;
  createScheduledJob(input: CreateScheduledJobInput): Promise<ScheduledJobRecord>;
  updateScheduledJob(
    jobId: string,
    updates: UpdateScheduledJobInput,
  ): Promise<ScheduledJobRecord | null>;
  deleteScheduledJob(jobId: string): Promise<boolean>;
  createScheduledJobRun(input: {
    jobId: string;
    chatId: string | null;
    triggerKind: ScheduleTriggerKind;
    startedAt?: string;
  }): Promise<ScheduledJobRunRecord>;
  finishScheduledJobRun(
    runId: string,
    input: {
      chatId?: string | null;
      status: Exclude<ScheduleRunStatus, 'running'>;
      error?: string | null;
      summary?: string | null;
      finishedAt?: string;
      durationMs?: number | null;
    },
  ): Promise<ScheduledJobRunRecord | null>;
  listScheduledJobRuns(jobId: string, limit?: number): Promise<ScheduledJobRunRecord[]>;
  failRunningScheduledJobRuns(reason: string): Promise<number>;
}

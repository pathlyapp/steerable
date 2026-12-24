import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  nextCronOccurrence,
  parseCronExpression,
  SchedulerService,
} from '../../src/scheduler/index.js';
import {
  cleanupTestStores,
  createTestStore,
  loadStorageModule,
} from '../storage/local-store-testkit.js';

await loadStorageModule();

const lockDirs: string[] = [];
const activeServices: SchedulerService[] = [];

function makeLockDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-lock-'));
  lockDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const svc of activeServices.splice(0)) {
    await svc.stop();
  }
  cleanupTestStores();
  for (const dir of lockDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Cron parser & nextCronOccurrence', () => {
  it('parses standard 5-field Cron expressions and computes next occurrence in IANA timezone', () => {
    const parsed = parseCronExpression('*/15 9-17 * * 1-5');
    expect([...parsed.minutes]).toEqual([0, 15, 30, 45]);
    expect([...parsed.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);

    // Wednesday 2026-12-23T08:50:00Z -> 09:00:00Z
    const after = new Date('2026-12-23T08:50:00.000Z');
    const next = nextCronOccurrence('0 9 * * 1-5', after, 'UTC');
    expect(next?.toISOString()).toBe('2026-12-23T09:00:00.000Z');

    expect(() => parseCronExpression('0 9 * *')).toThrow(/5 fields/);
  });
});

describe('SchedulerService persistence, restart recovery, and multi-instance lock', () => {
  it('executes due Cron and one-shot jobs, reuses dedicated chat, and records run history', async () => {
    const { store } = await createTestStore();
    let clock = new Date('2026-12-23T08:59:00.000Z');
    const woken: Array<{ chatId: string; message: string }> = [];

    const service = new SchedulerService({
      store: () => store,
      now: () => clock,
      wakeChat: async (chatId, input) => {
        woken.push({ chatId, message: input.message });
        await store.addMessage(chatId, 'user', input.message);
        await store.addMessage(chatId, 'assistant', 'Daily digest complete.');
        return { started: true, status: 200 };
      },
    });
    activeServices.push(service);

    const job = await service.createJob({
      name: 'Morning digest',
      scheduleKind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      prompt: 'Summarize repository status',
      targetMode: 'dedicated',
      enabled: true,
    });
    expect(job.nextRunAt).toBe('2026-12-23T09:00:00.000Z');

    // Advance clock past 09:00 UTC and run tick
    clock = new Date('2026-12-23T09:00:05.000Z');
    (service as unknown as { started: boolean }).started = true;
    await service.tick();
    await service.stop();

    expect(woken).toHaveLength(1);
    expect(woken[0]?.message).toBe('Summarize repository status');

    const updated = await service.getJob(job.id);
    expect(updated?.lastStatus).toBe('completed');
    expect(updated?.targetChatId).toBe(woken[0]?.chatId);
    expect(updated?.nextRunAt).toBe('2026-12-24T09:00:00.000Z');

    const runs = await service.listRuns(job.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      jobId: job.id,
      status: 'completed',
      summary: 'Daily digest complete.',
    });

    // Manual run reuses the same dedicated chat
    const manualRun = await service.runJobNow(job.id);
    expect(manualRun.chatId).toBe(woken[0]?.chatId);
    expect(woken).toHaveLength(2);
  });

  it('prevents duplicate firing across two SchedulerService instances sharing lockDir and fails over on stop', async () => {
    const { store } = await createTestStore();
    const lockDir = makeLockDir();
    let clock = new Date('2026-12-23T08:00:00.000Z');
    const triggers: string[] = [];

    const makeInstance = (tag: string) =>
      new SchedulerService({
        store: () => store,
        lockDir,
        now: () => clock,
        wakeChat: async (chatId, input) => {
          triggers.push(`${tag}:${chatId}:${input.sourceId}`);
          await store.addMessage(chatId, 'assistant', `Handled by ${tag}`);
          return { started: true, status: 200 };
        },
      });

    const primary = makeInstance('primary');
    const standby = makeInstance('standby');
    activeServices.push(primary, standby);

    const job = await primary.createJob({
      name: 'Hourly check',
      scheduleKind: 'cron',
      cronExpr: '0 * * * *',
      timezone: 'UTC',
      prompt: 'Check status',
      targetMode: 'dedicated',
      enabled: true,
    });
    expect(job.nextRunAt).toBe('2026-12-23T09:00:00.000Z');

    await primary.start();
    await standby.start();

    clock = new Date('2026-12-23T09:00:01.000Z');
    // Standby ticks first while primary holds the leader lock -> must NOT fire!
    await standby.tick();
    expect(triggers).toEqual([]);

    // Primary ticks -> fires once
    await primary.tick();
    await primary.stop();
    expect(triggers).toHaveLength(1);
    expect(triggers[0]?.startsWith('primary:')).toBe(true);

    // After primary stops and releases lock, standby acquires leadership on next due window
    clock = new Date('2026-12-23T10:00:01.000Z');
    await standby.tick();
    await standby.stop();
    expect(triggers).toHaveLength(2);
    expect(triggers[1]?.startsWith('standby:')).toBe(true);
  });

  it('sweeps interrupted running job runs to failed on host restart', async () => {
    const { store } = await createTestStore();
    const lockDir = makeLockDir();
    const clock = new Date('2026-12-23T09:00:00.000Z');

    const job = await store.createScheduledJob({
      name: 'Crash recovery job',
      scheduleKind: 'cron',
      cronExpr: '0 9 * * *',
      runAt: null,
      timezone: 'UTC',
      prompt: 'Run check',
      targetMode: 'dedicated',
      enabled: true,
      nextRunAt: null,
    });
    const staleRun = await store.createScheduledJobRun({
      jobId: job.id,
      chatId: null,
      triggerKind: 'scheduled',
      startedAt: '2026-12-23T08:59:00.000Z',
    });
    expect(staleRun.status).toBe('running');

    const restarted = new SchedulerService({
      store: () => store,
      lockDir,
      now: () => clock,
      wakeChat: async () => ({ started: true, status: 200 }),
    });
    activeServices.push(restarted);

    await restarted.start();
    await restarted.stop();

    const runs = await restarted.listRuns(job.id);
    expect(runs[0]?.status).toBe('failed');
    expect(runs[0]?.error).toContain('interrupted by host restart');

    const repairedJob = await restarted.getJob(job.id);
    expect(repairedJob?.nextRunAt).toBe('2026-12-24T09:00:00.000Z');
  });
});

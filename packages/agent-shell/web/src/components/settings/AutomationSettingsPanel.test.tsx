import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { requestMock } = vi.hoisted(() => ({
  requestMock: vi.fn(),
}));

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: () => true,
  getHostBridge: () => ({
    localBackend: {
      request: requestMock,
    },
    onPackEvent: () => () => {},
  }),
}));

const { AutomationSettingsPanel } = await import('./AutomationSettingsPanel');

afterEach(() => {
  cleanup();
  requestMock.mockReset();
});

describe('AutomationSettingsPanel', () => {
  it('renders scheduled jobs, triggers Run now, shows untrusted project banner with Trust action, and adds a hook', async () => {
    let trusted = false;
    let jobs = [
      {
        id: 'job-1',
        name: 'Daily repo digest',
        scheduleKind: 'cron',
        cronExpr: '0 9 * * 1-5',
        runAt: null,
        timezone: 'UTC',
        prompt: 'Summarize recent commits',
        targetMode: 'dedicated',
        targetChatId: 'chat-digest',
        projectId: null,
        agentId: null,
        enabled: true,
        nextRunAt: '2026-12-24T09:00:00.000Z',
        lastRunAt: '2026-12-23T09:00:00.000Z',
        lastStatus: 'completed',
        lastError: null,
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-23T09:00:00.000Z',
      },
    ];
    let hooksConfig: {
      version: 1;
      hooks: Record<string, Array<{ type: string; command?: string; matcher?: string }>>;
    } = { version: 1, hooks: {} };

    requestMock.mockImplementation(async (input: { method: string; path: string; body?: unknown }) => {
      if (input.method === 'GET' && input.path === '/api/v2/schedules') {
        return { jobs };
      }
      if (input.method === 'GET' && input.path.startsWith('/api/v2/hooks')) {
        return {
          path: '/tmp/user-data/hooks.json',
          config: hooksConfig,
          projectInspection: {
            path: '/tmp/repo/.steerable/hooks.json',
            exists: true,
            trusted,
            loaded: trusted,
            skippedUntrusted: !trusted,
            hookCount: 1,
          },
        };
      }
      if (input.method === 'POST' && input.path === '/api/v2/schedules/job-1/run') {
        return {
          run: {
            id: 'run-1',
            jobId: 'job-1',
            chatId: 'chat-digest',
            triggerKind: 'manual',
            status: 'completed',
            error: null,
            summary: 'All clean',
            startedAt: '2026-12-23T10:00:00.000Z',
            finishedAt: '2026-12-23T10:00:02.000Z',
            durationMs: 2000,
          },
          job: jobs[0],
        };
      }
      if (input.method === 'GET' && input.path.startsWith('/api/v2/schedules/job-1/runs')) {
        return {
          runs: [
            {
              id: 'run-1',
              jobId: 'job-1',
              chatId: 'chat-digest',
              triggerKind: 'manual',
              status: 'completed',
              error: null,
              summary: 'All clean',
              startedAt: '2026-12-23T10:00:00.000Z',
              finishedAt: '2026-12-23T10:00:02.000Z',
              durationMs: 2000,
            },
          ],
        };
      }
      if (input.method === 'PUT' && input.path === '/api/v2/projects/proj-1/trust') {
        trusted = true;
        return { success: true };
      }
      if (input.method === 'PUT' && input.path === '/api/v2/hooks') {
        const body = input.body as { config: typeof hooksConfig };
        hooksConfig = body.config;
        return { config: hooksConfig };
      }
      return {};
    });

    render(
      <MemoryRouter>
        <AutomationSettingsPanel defaultProjectId="proj-1" />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('schedule-row-job-1')).toBeTruthy();
    });
    expect(screen.getByTestId('hooks-untrusted-project-banner')).toBeTruthy();

    // Trust project button flips projectInspection to trusted & loaded
    fireEvent.click(screen.getByTestId('hooks-trust-project-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('hooks-trusted-project-banner')).toBeTruthy();
    });

    // Expand history and trigger Run now
    fireEvent.click(screen.getByTestId('schedule-history-toggle-job-1'));
    await waitFor(() => {
      expect(screen.getByText('All clean')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('schedule-run-now-job-1'));
    await waitFor(() => {
      expect(
        requestMock.mock.calls.some(
          ([req]) => req.method === 'POST' && req.path === '/api/v2/schedules/job-1/run',
        ),
      ).toBe(true);
    });

    // Add a user PostToolUse hook
    fireEvent.click(screen.getByTestId('hooks-add-toggle'));
    fireEvent.change(screen.getByTestId('hook-input-command'), {
      target: { value: 'npm run format' },
    });
    fireEvent.change(screen.getByTestId('hook-input-matcher'), {
      target: { value: 'local_write_file' },
    });
    fireEvent.click(screen.getByTestId('hook-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('hook-row-PostToolUse-0')).toBeTruthy();
    });
    expect(screen.getByText('npm run format')).toBeTruthy();
  });
});

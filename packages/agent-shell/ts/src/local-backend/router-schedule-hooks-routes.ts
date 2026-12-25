import { getUserDataDir } from '../runtime.js';
import type { ScopedStore } from '../storage/scoped-store.js';
import type { ToolRouter } from '../tool-router.js';
import {
  loadProjectHooksConfig,
  readUserHooksConfig,
  writeUserHooksConfig,
} from '../hooks/index.js';
import type { SchedulerService } from '../scheduler/index.js';
import {
  notFound,
  toRecord,
  type LocalBackendRequest,
  type LocalBackendResponse,
} from './router-helpers.js';

export interface ScheduleHooksRouteContext {
  request: LocalBackendRequest;
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  store: ScopedStore;
  toolRouter: ToolRouter;
  getScheduler: () => SchedulerService;
}

export async function handleScheduleHooksHttpRoute(
  ctx: ScheduleHooksRouteContext,
): Promise<LocalBackendResponse | null> {
  const { request, method, pathname, searchParams, store, toolRouter, getScheduler } = ctx;

  if (method === 'GET' && pathname === '/api/v2/hooks') {
    const userCfg = readUserHooksConfig({
      userDataDir: getUserDataDir(),
      includeSharedHome: false,
    });
    let projectInspection = null;
    const queryProjectId = searchParams.get('projectId')?.trim() || '';
    const queryChatId = searchParams.get('chatId')?.trim() || '';
    const projectRegistry = toolRouter.projectRegistry;
    let resolvedProjectId = queryProjectId;
    if (!resolvedProjectId && queryChatId) {
      resolvedProjectId = (await store.getChat(queryChatId))?.projectId ?? '';
    }
    if (resolvedProjectId && projectRegistry) {
      const proj = projectRegistry.get(resolvedProjectId);
      if (proj) {
        projectInspection = loadProjectHooksConfig(
          proj.folderPath,
          projectRegistry.isTrusted(proj.id),
        ).inspection;
      }
    }
    return {
      status: 200,
      data: {
        path: userCfg.primaryPath,
        config: userCfg.doc,
        ...(userCfg.error ? { error: userCfg.error } : {}),
        projectInspection,
      },
    };
  }

  if ((method === 'PUT' || method === 'POST') && pathname === '/api/v2/hooks') {
    try {
      const payload = toRecord(request.body);
      const saved = writeUserHooksConfig(payload.config ?? payload, getUserDataDir());
      return {
        status: 200,
        data: {
          config: saved,
        },
      };
    } catch (err) {
      return {
        status: 400,
        data: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (method === 'GET' && pathname === '/api/v2/schedules') {
    try {
      const jobs = await getScheduler().listJobs();
      return { status: 200, data: { jobs } };
    } catch (err) {
      return { status: 503, data: { error: err instanceof Error ? err.message : String(err) } };
    }
  }

  if (method === 'POST' && pathname === '/api/v2/schedules') {
    try {
      const payload = toRecord(request.body);
      const job = await getScheduler().createJob({
        name: String(payload.name ?? ''),
        scheduleKind: payload.scheduleKind === 'once' ? 'once' : 'cron',
        cronExpr: typeof payload.cronExpr === 'string' ? payload.cronExpr : null,
        runAt: typeof payload.runAt === 'string' ? payload.runAt : null,
        delaySeconds:
          typeof payload.delaySeconds === 'number' ? payload.delaySeconds : undefined,
        timezone: typeof payload.timezone === 'string' ? payload.timezone : undefined,
        prompt: String(payload.prompt ?? ''),
        targetMode:
          payload.targetMode === 'chat' || payload.targetMode === 'new_each_run'
            ? payload.targetMode
            : 'dedicated',
        targetChatId: typeof payload.targetChatId === 'string' ? payload.targetChatId : null,
        projectId: typeof payload.projectId === 'string' ? payload.projectId : null,
        agentId: typeof payload.agentId === 'string' ? payload.agentId : null,
        enabled: payload.enabled !== false,
      });
      return { status: 200, data: { job } };
    } catch (err) {
      return { status: 400, data: { error: err instanceof Error ? err.message : String(err) } };
    }
  }

  const scheduleRunNowMatch = pathname.match(/^\/api\/v2\/schedules\/([^/]+)\/run$/);
  if (method === 'POST' && scheduleRunNowMatch) {
    const jobId = decodeURIComponent(scheduleRunNowMatch[1]!);
    try {
      const run = await getScheduler().runJobNow(jobId);
      const job = await getScheduler().getJob(jobId);
      return { status: 200, data: { run, job } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes('not found')
        ? 404
        : msg.includes('already running')
          ? 409
          : 400;
      return { status, data: { error: msg } };
    }
  }

  const scheduleRunsMatch = pathname.match(/^\/api\/v2\/schedules\/([^/]+)\/runs$/);
  if (method === 'GET' && scheduleRunsMatch) {
    const jobId = decodeURIComponent(scheduleRunsMatch[1]!);
    const rawLimit = Number(searchParams.get('limit') ?? '20');
    const limit = Number.isFinite(rawLimit) ? rawLimit : 20;
    try {
      const job = await getScheduler().getJob(jobId);
      if (!job) return notFound('Schedule not found');
      const runs = await getScheduler().listRuns(jobId, limit);
      return { status: 200, data: { runs } };
    } catch (err) {
      return { status: 400, data: { error: err instanceof Error ? err.message : String(err) } };
    }
  }

  const scheduleItemMatch = pathname.match(/^\/api\/v2\/schedules\/([^/]+)$/);
  if (scheduleItemMatch) {
    const jobId = decodeURIComponent(scheduleItemMatch[1]!);
    if (method === 'GET') {
      const job = await getScheduler().getJob(jobId);
      if (!job) return notFound('Schedule not found');
      return { status: 200, data: { job } };
    }
    if (method === 'PATCH' || method === 'PUT') {
      try {
        const payload = toRecord(request.body);
        const job = await getScheduler().updateJob(jobId, {
          ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
          ...(payload.scheduleKind === 'cron' || payload.scheduleKind === 'once'
            ? { scheduleKind: payload.scheduleKind }
            : {}),
          ...(payload.cronExpr !== undefined
            ? { cronExpr: typeof payload.cronExpr === 'string' ? payload.cronExpr : null }
            : {}),
          ...(payload.runAt !== undefined
            ? { runAt: typeof payload.runAt === 'string' ? payload.runAt : null }
            : {}),
          ...(typeof payload.delaySeconds === 'number'
            ? { delaySeconds: payload.delaySeconds }
            : {}),
          ...(typeof payload.timezone === 'string' ? { timezone: payload.timezone } : {}),
          ...(typeof payload.prompt === 'string' ? { prompt: payload.prompt } : {}),
          ...(payload.targetMode === 'dedicated' ||
          payload.targetMode === 'chat' ||
          payload.targetMode === 'new_each_run'
            ? { targetMode: payload.targetMode }
            : {}),
          ...(payload.targetChatId !== undefined
            ? {
                targetChatId:
                  typeof payload.targetChatId === 'string' ? payload.targetChatId : null,
              }
            : {}),
          ...(payload.projectId !== undefined
            ? { projectId: typeof payload.projectId === 'string' ? payload.projectId : null }
            : {}),
          ...(payload.agentId !== undefined
            ? { agentId: typeof payload.agentId === 'string' ? payload.agentId : null }
            : {}),
          ...(typeof payload.enabled === 'boolean' ? { enabled: payload.enabled } : {}),
        });
        if (!job) return notFound('Schedule not found');
        return { status: 200, data: { job } };
      } catch (err) {
        return { status: 400, data: { error: err instanceof Error ? err.message : String(err) } };
      }
    }
    if (method === 'DELETE') {
      const deleted = await getScheduler().deleteJob(jobId);
      if (!deleted) return notFound('Schedule not found');
      return { status: 200, data: { success: true, deleted } };
    }
  }

  return null;
}

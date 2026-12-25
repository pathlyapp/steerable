import { randomUUID } from 'crypto';
import os from 'node:os';
import path from 'node:path';
import { readFile, realpath, stat } from 'node:fs/promises';
import { getUserDataDir, shellOpenPath, shellRevealPath } from '../runtime.js';
import type { HeldWriteLease } from '../storage/write-lease.js';
import { getSidecarSupervisor } from '../llm/index.js';
import { getActiveCoreLoopStreamId } from './coreloop-stream.js';
import {
  readSidecarHistoryEntries,
  timelineFromHistoryEntries,
} from './task-process.js';
import type { ScopedStore } from '../storage/scoped-store.js';
import { getBrand } from '../brand.js';
import type { ToolRouter } from '../tool-router.js';
import {
  getResolvedHostTools,
  resolveRuntimeLlmSettings,
} from '../host-tools-runtime.js';
import { resolveBranchActivation } from './branch-helper.js';
import { detectInterruptedTurn } from './interrupted-helper.js';
import { getProductConfig } from '../product-config.js';
import {
  chatAttachmentsDirPath,
  findViewedImageSnapshot,
  isValidChatAttachmentsKey,
} from '../attachments.js';
import { canonicalFencePath } from '../fence-path.js';
import { listProjectRuleFiles, loadProjectRuleFiles } from '../project-rules.js';
import {
  allocateProjectHome,
  chatWorkspacePath,
  ensureProjectHome,
  expandUserPath,
} from '../project-home.js';
import type { TaskService } from './task-service.js';
import { getLiveStream } from './live-stream.js';
import { compactHistory, forkHistory, rewindFrom, type StoredTurn } from './history-edit.js';
import {
  copyForkDirectory,
  DEFAULT_FORK_WORKSPACE_MAX_BYTES,
  directorySizeBytes,
  forkPathRewriter,
  removeForkDirectory,
} from './fork-copy.js';
import { collectPackExecWritableRoots } from './pack-turn-hooks.js';
import { resolveMentionedPaths } from './mentioned-paths.js';
import {
  bumpSessionCompactionEpoch,
  getSessionCompactionEpoch,
} from '../memory/injector.js';
import {
  actionPathsFromMetadata,
  badRequest,
  chatBusyResponse,
  downloadMimeForPath,
  extractActionReferencedPaths,
  forkTitle,
  isPathInsideRoot,
  MAX_LOCAL_DOWNLOAD_BYTES,
  notFound,
  parsePositiveIntParam,
  parseSourceFolders,
  persistedAgentIdFromMetadata,
  readProjectOrderIds,
  relativeRulePath,
  toRecord,
  turnFilePathsFromMetadata,
  type LocalBackendBroadcast,
  type LocalBackendRequest,
  type LocalBackendResponse,
  type ResolvedChatProject,
} from './router-helpers.js';

export interface SessionRouteContext {
  request: LocalBackendRequest;
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  store: ScopedStore;
  toolRouter: ToolRouter;
  taskService: TaskService | null;
  broadcast: LocalBackendBroadcast | null;
  tryChatLock: (chatId: string) => HeldWriteLease | null;
  historyTurns: (chatId: string) => Promise<StoredTurn[]>;
  resolveChatProject: (chatId: string) => Promise<ResolvedChatProject | null>;
  resolveChatWorkspaceRoot: (chatId: string) => Promise<string>;
}

async function forkChat(
  ctx: SessionRouteContext,
  chatId: string,
  body: unknown,
): Promise<LocalBackendResponse> {
  const { store, tryChatLock, historyTurns } = ctx;
  const chat = await store.getChat(chatId);
  if (!chat) return { status: 404, data: { detail: 'chat not found' } };
  const lease = tryChatLock(chatId);
  if (!lease) return chatBusyResponse();
  let createdId: string | null = null;
  let attachmentsDst: string | null = null;
  let workspaceDst: string | null = null;
  try {
    const workspaceSrc = chat.projectId ? null : chatWorkspacePath(chatId);
    const maxBytes = getProductConfig().forkWorkspaceMaxBytes ?? DEFAULT_FORK_WORKSPACE_MAX_BYTES;
    if (workspaceSrc) {
      const bytes = directorySizeBytes(workspaceSrc);
      if (bytes > maxBytes) {
        return {
          status: 413,
          data: {
            code: 'workspace_too_large',
            bytes,
            maxBytes,
            message: '工作区太大，无法分叉',
          },
        };
      }
    }
    const title = forkTitle(chat.title, toRecord(body).locale);
    const created = await store.createChat(title, chat.agentId, chat.projectId);
    createdId = created.id;
    await store.updateChat(created.id, { forkedFrom: chat.id });
    attachmentsDst = chatAttachmentsDirPath(created.id);
    await copyForkDirectory(chatAttachmentsDirPath(chatId), attachmentsDst);
    if (workspaceSrc) {
      workspaceDst = chatWorkspacePath(created.id);
      await copyForkDirectory(workspaceSrc, workspaceDst);
    }
    const rewrite = forkPathRewriter(chatId, created.id);
    for (const write of forkHistory(await historyTurns(chatId), rewrite)) {
      await store.addMessage(created.id, write.role, write.content, write.messageMetadata);
    }
    return { status: 200, data: { chatId: created.id } };
  } catch (err) {
    console.warn('[local-backend] fork failed', { chatId, err });
    if (createdId) {
      try {
        await store.deleteChat(createdId);
      } catch (deleteErr) {
        console.warn('[local-backend] fork rollback failed', { chatId: createdId, deleteErr });
      }
    }
    if (attachmentsDst) await removeForkDirectory(attachmentsDst);
    if (workspaceDst) await removeForkDirectory(workspaceDst);
    return { status: 500, data: { detail: 'Fork failed' } };
  } finally {
    lease.release();
  }
}

/**
 * Downloads a turn artifact or workspace file as base64 JSON after verifying
 * that the target belongs to the chat's workspace, project, or recorded turn metadata.
 */
async function handleLocalFileDownload(
  ctx: SessionRouteContext,
  chatIdRaw: string,
  targetRaw: string,
): Promise<LocalBackendResponse> {
  const { store, resolveChatProject, resolveChatWorkspaceRoot } = ctx;
  if (!getResolvedHostTools()['local-fs'].capability) {
    return { status: 403, data: { detail: '本地文件能力已关闭' } };
  }
  const chatId = chatIdRaw.trim();
  if (!chatId || !isValidChatAttachmentsKey(chatId)) {
    return { status: 400, data: { detail: 'chatId 无效' } };
  }
  const chat = await store.getChat(chatId);
  if (!chat) {
    return { status: 404, data: { detail: 'chat not found' } };
  }
  const target = targetRaw.trim();
  if (!target || target.includes('\0') || !path.isAbsolute(target)) {
    return { status: 400, data: { detail: '需要文件的绝对路径' } };
  }

  let realPath: string | null = null;
  let fileStat: Awaited<ReturnType<typeof stat>> | null = null;
  try {
    const resolvedReal = await realpath(target);
    const st = await stat(resolvedReal);
    if (st.isFile()) {
      realPath = resolvedReal;
      fileStat = st;
    }
  } catch {
    realPath = null;
    fileStat = null;
  }

  if (!realPath || !fileStat) {
    const snapshot = await findViewedImageSnapshot(chatId, target);
    if (!snapshot) {
      return { status: 404, data: { detail: '找不到这个文件' } };
    }
    try {
      const snapshotReal = await realpath(snapshot);
      const snapshotStat = await stat(snapshotReal);
      if (
        !snapshotStat.isFile() ||
        !isPathInsideRoot(chatAttachmentsDirPath(chatId), snapshotReal)
      ) {
        return { status: 404, data: { detail: '找不到这个文件' } };
      }
      if (snapshotStat.size > MAX_LOCAL_DOWNLOAD_BYTES) {
        return {
          status: 413,
          data: {
            detail: `文件太大，无法直接下载（上限 ${Math.round(MAX_LOCAL_DOWNLOAD_BYTES / 1024 / 1024)}MB）`,
          },
        };
      }
      const buffer = await readFile(snapshotReal);
      return {
        status: 200,
        data: {
          fileName: path.basename(target),
          mime: downloadMimeForPath(snapshotReal),
          size: buffer.length,
          base64: buffer.toString('base64'),
        },
      };
    } catch {
      return { status: 404, data: { detail: '找不到这个文件' } };
    }
  }

  if (fileStat.size > MAX_LOCAL_DOWNLOAD_BYTES) {
    return {
      status: 413,
      data: {
        detail: `文件太大，无法直接下载（上限 ${Math.round(MAX_LOCAL_DOWNLOAD_BYTES / 1024 / 1024)}MB）`,
      },
    };
  }

  const wanted = new Set([
    canonicalFencePath(path.resolve(target)),
    canonicalFencePath(realPath),
  ]);
  let allowed = false;
  const teamUserRoot = process.env.DEEPPATH_TEAM_USER_DATA_ROOT?.trim();
  if (teamUserRoot) {
    const roots = [getUserDataDir()];
    try {
      const project = await resolveChatProject(chatId);
      if (project) roots.push(project.folderPath, ...project.sourceFolders);
    } catch {
      // Fall back to user data directory if project registry is unavailable.
    }
    allowed = roots.some((root) => isPathInsideRoot(root, realPath));
  } else {
    try {
      const project = await resolveChatProject(chatId);
      const workspaceRoot = project
        ? project.folderPath
        : await resolveChatWorkspaceRoot(chatId);
      const chatRoots = [
        workspaceRoot,
        ...(project?.sourceFolders ?? []),
        chatAttachmentsDirPath(chatId),
        ...collectPackExecWritableRoots(chatId),
      ];
      allowed = chatRoots.some((root) => isPathInsideRoot(root, realPath));
    } catch {
      allowed = false;
    }
    if (!allowed) {
      const live = getLiveStream(chatId);
      if (live?.executedActions) {
        for (const listed of extractActionReferencedPaths(live.executedActions)) {
          if (path.isAbsolute(listed) && wanted.has(canonicalFencePath(path.resolve(listed)))) {
            allowed = true;
            break;
          }
        }
      }
    }
    if (!allowed) {
      const messages = await store.listMessages(chatId, 1000);
      for (const message of messages) {
        const candidates = [
          ...turnFilePathsFromMetadata(message.messageMetadata),
          ...actionPathsFromMetadata(message.messageMetadata),
        ];
        for (const listed of candidates) {
          if (path.isAbsolute(listed) && wanted.has(canonicalFencePath(path.resolve(listed)))) {
            allowed = true;
            break;
          }
        }
        if (allowed) break;
      }
    }
  }
  if (!allowed) {
    return { status: 404, data: { detail: '这个文件不属于当前对话' } };
  }

  const buffer = await readFile(realPath);
  return {
    status: 200,
    data: {
      fileName: path.basename(realPath),
      mime: downloadMimeForPath(realPath),
      size: buffer.length,
      base64: buffer.toString('base64'),
    },
  };
}

export async function handleSessionHttpRoute(
  ctx: SessionRouteContext,
): Promise<LocalBackendResponse | null> {
  const {
    request,
    method,
    pathname,
    searchParams,
    store,
    toolRouter,
    taskService,
    broadcast,
    tryChatLock,
    historyTurns,
    resolveChatWorkspaceRoot,
  } = ctx;

  if (method === 'GET' && pathname === '/api/v2/chats') {
    const page = parsePositiveIntParam(searchParams.get('page'), 1);
    const limit = parsePositiveIntParam(searchParams.get('limit'), 50);
    const { chats, total } = await store.listChats(page, limit);
    return {
      status: 200,
      data: {
        chats: chats.map((chat) => ({
          id: chat.id,
          projectId: chat.projectId ?? null,
          userId: chat.userId,
          title: chat.title,
          agentId: chat.agentId,
          createdAt: chat.createdAt,
          updatedAt: chat.updatedAt,
          isPinned: chat.isPinned,
          systemPrompt: chat.systemPrompt,
          pinnedRefs: chat.pinnedRefs,
        })),
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / Math.max(1, limit))),
          hasMore: page * limit < total,
        },
      },
    };
  }

  const branchesMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/branches$/);
  if (method === 'GET' && branchesMatch) {
    const chatId = branchesMatch[1];
    const chat = await store.getChat(chatId);
    if (!chat) return { status: 404, data: { detail: 'chat not found' } };
    const activeRecordId = (await store.getChatRecordId(chatId)) ?? chatId;
    const supervisor = getSidecarSupervisor();
    const branches = supervisor ? await supervisor.sessionBranches(activeRecordId) : null;
    return {
      status: 200,
      data: {
        activeRecordId,
        lineage: branches?.lineage ?? [],
        children: branches?.children ?? [],
      },
    };
  }

  const branchTreeMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/branches\/tree$/);
  if (method === 'GET' && branchTreeMatch) {
    const chatId = branchTreeMatch[1];
    const chat = await store.getChat(chatId);
    if (!chat) return { status: 404, data: { detail: 'chat not found' } };
    const activeRecordId = (await store.getChatRecordId(chatId)) ?? chatId;
    const supervisor = getSidecarSupervisor();
    const family = supervisor ? await supervisor.sessionTree(activeRecordId) : null;
    return {
      status: 200,
      data: {
        activeRecordId,
        tree: family?.tree ?? null,
        nodeCount: family?.nodeCount ?? 0,
        truncated: family?.truncated ?? false,
      },
    };
  }

  const activateMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/branches\/activate$/);
  if (method === 'POST' && activateMatch) {
    const chatId = activateMatch[1];
    const chat = await store.getChat(chatId);
    if (!chat) return { status: 404, data: { detail: 'chat not found' } };
    const payload = toRecord(request.body);
    const targetRecordId = typeof payload.recordId === 'string' ? payload.recordId : '';
    if (!targetRecordId) {
      return { status: 400, data: { detail: 'recordId is required' } };
    }
    const supervisor = getSidecarSupervisor();
    if (!supervisor) {
      return { status: 503, data: { detail: 'sidecar unavailable' } };
    }
    const activeRecordId = (await store.getChatRecordId(chatId)) ?? chatId;
    const family = await supervisor.sessionTree(activeRecordId);
    const activation = resolveBranchActivation(
      activeRecordId,
      family?.tree ?? null,
      targetRecordId,
    );
    if (!activation.ok) {
      return { status: 403, data: { detail: 'record is outside the chat branch family' } };
    }
    const projection = await supervisor.sessionMessages(targetRecordId);
    if (!projection) {
      return { status: 404, data: { detail: `record not found: ${targetRecordId}` } };
    }
    await store.setChatRecordId(chatId, targetRecordId);
    await store.replaceChatMessages(
      chatId,
      projection.messages
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
    );
    return {
      status: 200,
      data: { activeRecordId: targetRecordId, messageCount: projection.messages.length },
    };
  }

  if (method === 'POST' && pathname === '/api/v2/chats/new') {
    const payload = toRecord(request.body);
    const projectId =
      typeof payload.projectId === 'string' && payload.projectId.trim()
        ? payload.projectId.trim()
        : null;
    if (projectId && !getResolvedHostTools().projects.capability) {
      return { status: 403, data: { detail: 'Projects are disabled for this product' } };
    }
    if (projectId) {
      const project = toolRouter.projectRegistry?.get(projectId);
      if (!project) {
        return {
          status: 400,
          data: { detail: `项目不存在：${projectId}` },
        };
      }
    }
    const created = await store.createChat(
      '新对话',
      typeof payload.agentId === 'string' ? payload.agentId : getBrand().defaultAgentId,
      projectId,
    );
    return {
      status: 200,
      data: {
        success: true,
        chatId: created.id,
        projectId: created.projectId ?? null,
        isTemporary: false,
        initialMessages: [],
      },
    };
  }

  if (method === 'POST' && pathname === '/api/v2/chats/prune-empty') {
    const payload = toRecord(request.body);
    const exceptChatId =
      typeof payload.exceptChatId === 'string' && payload.exceptChatId.trim()
        ? payload.exceptChatId.trim()
        : null;
    const deletedChatIds = await store.deleteEmptyChats(exceptChatId);
    return { status: 200, data: { deletedChatIds } };
  }

  if (
    (pathname === '/api/v2/projects' || pathname.startsWith('/api/v2/projects/')) &&
    !getResolvedHostTools().projects.capability
  ) {
    return { status: 403, data: { error: 'Projects are disabled for this product' } };
  }

  if (pathname === '/api/v2/projects') {
    const registry = toolRouter.projectRegistry;
    if (!registry) {
      return { status: 503, data: { error: '项目注册表不可用' } };
    }
    if (method === 'GET') {
      return { status: 200, data: { projects: registry.list() } };
    }
    if (method === 'POST') {
      const payload = toRecord(request.body);
      try {
        const name = String(payload.name || '');
        const sourceFolders = parseSourceFolders(payload.sourceFolders);
        let folderPath =
          typeof payload.folderPath === 'string' ? expandUserPath(payload.folderPath) : '';
        if (!folderPath) {
          folderPath = allocateProjectHome(name);
          ensureProjectHome(folderPath);
        }
        const project = registry.create({
          name,
          folderPath,
          sourceFolders,
        });
        return { status: 200, data: { success: true, project } };
      } catch (err) {
        return {
          status: 400,
          data: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }
  }

  if (pathname === '/api/v2/projects/order' && method === 'PUT') {
    const registry = toolRouter.projectRegistry;
    if (!registry) {
      return { status: 503, data: { error: '项目注册表不可用' } };
    }
    const orderedIds = readProjectOrderIds(toRecord(request.body).orderedIds);
    if (!orderedIds) {
      return { status: 400, data: { error: 'orderedIds 必须是项目 id 列表' } };
    }
    return {
      status: 200,
      data: { success: true, projects: registry.reorder(orderedIds) },
    };
  }

  if (pathname === '/api/v2/projects/resolve' && method === 'POST') {
    const registry = toolRouter.projectRegistry;
    if (!registry) {
      return { status: 503, data: { error: '项目注册表不可用' } };
    }
    const payload = toRecord(request.body);
    const folderPath =
      typeof payload.folderPath === 'string' ? expandUserPath(payload.folderPath) : '';
    if (!folderPath.trim()) {
      return { status: 400, data: { error: '项目文件夹不能为空' } };
    }
    try {
      const resolved = registry.resolveByFolder(folderPath, {
        ...(payload.origin === 'cli' ? { origin: 'cli' as const } : {}),
      });
      return {
        status: 200,
        data: { project: resolved.project, created: resolved.created },
      };
    } catch (err) {
      return {
        status: 400,
        data: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  const projectMatch = pathname.match(/^\/api\/v2\/projects\/([^/]+)$/);
  if (projectMatch) {
    const projectId = decodeURIComponent(projectMatch[1]);
    const registry = toolRouter.projectRegistry;
    if (!registry) {
      return { status: 503, data: { error: '项目注册表不可用' } };
    }
    if (method === 'PUT') {
      const payload = toRecord(request.body);
      try {
        const project = registry.update(projectId, {
          name: typeof payload.name === 'string' ? payload.name : undefined,
          folderPath:
            typeof payload.folderPath === 'string'
              ? expandUserPath(payload.folderPath)
              : undefined,
          sourceFolders:
            payload.sourceFolders === undefined
              ? undefined
              : parseSourceFolders(payload.sourceFolders),
        });
        return { status: 200, data: { success: true, project } };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          status: message.includes('不存在') ? 404 : 400,
          data: { error: message },
        };
      }
    }
    if (method === 'DELETE') {
      const ok = registry.delete(projectId);
      if (!ok) return notFound('项目不存在');
      const detached = await store.clearProjectAssignment(projectId);
      return { status: 200, data: { success: true, detachedChats: detached } };
    }
  }

  const projectTrustMatch = pathname.match(/^\/api\/v2\/projects\/([^/]+)\/trust$/);
  if (projectTrustMatch && method === 'PUT') {
    const projectId = decodeURIComponent(projectTrustMatch[1]);
    const registry = toolRouter.projectRegistry;
    if (!registry) {
      return { status: 503, data: { error: '项目注册表不可用' } };
    }
    const payload = toRecord(request.body);
    try {
      const project = registry.setTrusted(projectId, payload.trusted === true);
      return { status: 200, data: { success: true, project } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        status: message.includes('不存在') ? 404 : 400,
        data: { error: message },
      };
    }
  }

  const chatTasksMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/tasks$/);
  if (method === 'GET' && chatTasksMatch) {
    if (!taskService) {
      return { status: 503, data: { detail: 'task service unavailable' } };
    }
    const chatId = chatTasksMatch[1];
    const chat = await store.getChat(chatId);
    if (!chat) return { status: 404, data: { detail: 'chat not found' } };
    return { status: 200, data: { tasks: await store.listTasks(chatId) } };
  }

  const taskProcessMatch = pathname.match(/^\/api\/v2\/tasks\/([^/]+)\/process$/);
  if (method === 'GET' && taskProcessMatch) {
    if (!taskService) {
      return { status: 503, data: { detail: 'task service unavailable' } };
    }
    const snapshot = await taskService.getProcess(taskProcessMatch[1]);
    if (!snapshot) return { status: 404, data: { detail: '任务不存在' } };
    return {
      status: 200,
      data: {
        task: snapshot.task,
        timeline: snapshot.timeline,
        live: snapshot.live,
        stale: snapshot.stale,
      },
    };
  }

  if (method === 'GET' && pathname === '/api/v2/child-process') {
    const recordId = searchParams.get('recordId')?.trim();
    if (!recordId) {
      return { status: 400, data: { detail: 'recordId is required' } };
    }
    const entries = readSidecarHistoryEntries(recordId);
    return {
      status: 200,
      data: { recordId, timeline: timelineFromHistoryEntries(entries) },
    };
  }

  const childStopMatch = pathname.match(/^\/api\/v2\/children\/([^/]+)\/stop$/);
  if (childStopMatch && method === 'POST') {
    const chatId = searchParams.get('session')?.trim();
    const childId = searchParams.get('child')?.trim();
    if (!chatId || !childId) {
      return {
        status: 400,
        data: { detail: 'session and child query parameters are required' },
      };
    }
    const supervisor = getSidecarSupervisor();
    if (!supervisor) {
      return { status: 503, data: { detail: 'sidecar unavailable' } };
    }
    const result = await supervisor.childrenInterrupt(chatId, childId);
    if (!result) {
      return { status: 502, data: { detail: 'children interrupt failed' } };
    }
    return { status: 200, data: result };
  }

  const childResumeMatch = pathname.match(/^\/api\/v2\/children\/([^/]+)\/resume$/);
  if (childResumeMatch && method === 'POST') {
    const parentRecordId = searchParams.get('session')?.trim();
    const childId = searchParams.get('child')?.trim();
    if (!parentRecordId || !childId) {
      return {
        status: 400,
        data: { detail: 'session and child query parameters are required' },
      };
    }
    const supervisor = getSidecarSupervisor();
    if (!supervisor) {
      return { status: 503, data: { detail: 'sidecar unavailable' } };
    }
    const listed = await supervisor.childrenList({
      parentRecordId,
      includeFinished: true,
    });
    if (!listed) {
      return { status: 502, data: { detail: 'children list failed' } };
    }
    const child = listed.children.find((row) => row.childId === childId);
    if (!child) {
      return {
        status: 404,
        data: { detail: `no child ${childId} for session ${parentRecordId}` },
      };
    }
    if (!child.resumable) {
      return {
        status: 409,
        data: {
          detail:
            child.status === 'closed'
              ? `child ${childId} is closed; have the parent spawn a new one`
              : `child ${childId} is ${child.status}; wait for it to settle`,
        },
      };
    }
    const payload = toRecord(request.body);
    const message =
      typeof payload.message === 'string' && payload.message.trim()
        ? payload.message.trim()
        : 'Continue the original task.';
    return {
      status: 200,
      data: {
        recordId: child.recordId,
        childId: child.childId,
        profile: child.profile,
        depth: child.depth,
        message,
        instruction: `Call agent_send with childId "${childId}" and this message: ${message}`,
      },
    };
  }

  if (method === 'GET' && pathname === '/api/v2/children') {
    const supervisor = getSidecarSupervisor();
    if (!supervisor) {
      return { status: 503, data: { detail: 'sidecar unavailable' } };
    }
    const parentRecordId = searchParams.get('session')?.trim();
    const includeFinished = searchParams.get('active') !== '1';
    const previewChars = Number(searchParams.get('previewChars') ?? '0');
    const listed = await supervisor.childrenList({
      ...(parentRecordId ? { parentRecordId } : {}),
      includeFinished,
      ...(Number.isFinite(previewChars) && previewChars > 0
        ? { answerPreviewChars: Math.trunc(previewChars) }
        : {}),
    });
    if (!listed) {
      return { status: 502, data: { detail: 'children list failed' } };
    }
    return { status: 200, data: listed };
  }

  const taskActionMatch = pathname.match(/^\/api\/v2\/tasks\/([^/]+)\/(merge|discard)$/);
  if (method === 'POST' && taskActionMatch) {
    if (!taskService) {
      return { status: 503, data: { detail: 'task service unavailable' } };
    }
    const [, taskId, action] = taskActionMatch;
    try {
      const task =
        action === 'merge'
          ? await taskService.mergeTaskWorktree(taskId)
          : await taskService.discardTaskWorktree(taskId);
      return { status: 200, data: { success: true, task } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('任务不存在')) {
        return { status: 404, data: { detail: message } };
      }
      return { status: 409, data: { detail: message } };
    }
  }

  const worktreesListMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/worktrees$/);
  if (worktreesListMatch && method === 'GET') {
    const worktreeService = toolRouter.getWorktreeService?.() ?? null;
    if (!worktreeService) {
      return { status: 503, data: { detail: 'worktree service unavailable' } };
    }
    const chatId = decodeURIComponent(worktreesListMatch[1]);
    const includeStatus = searchParams.get('status') === '1';
    try {
      const worktrees = await worktreeService.listWorktrees(chatId);
      if (!includeStatus) {
        return { status: 200, data: { worktrees } };
      }
      const detailed = await Promise.all(
        worktrees.map((w) => worktreeService.inspectWorktree(chatId, w.name)),
      );
      return { status: 200, data: { worktrees: detailed } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { status: 400, data: { detail: message } };
    }
  }

  const worktreeItemMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/worktrees\/([^/]+)$/);
  if (worktreeItemMatch && (method === 'GET' || method === 'DELETE')) {
    const worktreeService = toolRouter.getWorktreeService?.() ?? null;
    if (!worktreeService) {
      return { status: 503, data: { detail: 'worktree service unavailable' } };
    }
    const chatId = decodeURIComponent(worktreeItemMatch[1]);
    const wtName = decodeURIComponent(worktreeItemMatch[2]);
    try {
      if (method === 'GET') {
        const worktree = await worktreeService.inspectWorktree(chatId, wtName);
        return { status: 200, data: { worktree } };
      }
      const removed = await worktreeService.removeWorktree(chatId, wtName, {
        deleteBranch: true,
      });
      return { status: 200, data: { success: true, ...removed } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes('未找到') ? 404 : 400;
      return { status, data: { detail: message } };
    }
  }

  const worktreeMergeMatch = pathname.match(
    /^\/api\/v2\/chats\/([^/]+)\/worktrees\/([^/]+)\/merge$/,
  );
  if (worktreeMergeMatch && method === 'POST') {
    const worktreeService = toolRouter.getWorktreeService?.() ?? null;
    if (!worktreeService) {
      return { status: 503, data: { detail: 'worktree service unavailable' } };
    }
    const chatId = decodeURIComponent(worktreeMergeMatch[1]);
    const wtName = decodeURIComponent(worktreeMergeMatch[2]);
    const body = toRecord(request.body);
    try {
      const result = await worktreeService.mergeWorktree(
        chatId,
        wtName,
        typeof body.commitMessage === 'string' ? body.commitMessage : undefined,
        { dryRun: body.dryRun === true },
      );
      return { status: 200, data: { success: true, ...result } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes('未找到') ? 404 : 409;
      return { status, data: { detail: message } };
    }
  }

  const projectContextMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/project-context$/);
  if (projectContextMatch && method === 'GET') {
    const chatId = projectContextMatch[1];
    const chat = await store.getChat(chatId);
    if (!chat) return notFound('Chat not found');
    const registry = toolRouter.projectRegistry;
    const project = chat.projectId && registry ? registry.get(chat.projectId) : null;
    if (!project) {
      return { status: 200, data: { project: null } };
    }
    const trusted = registry!.isTrusted(project.id);
    const files = trusted
      ? loadProjectRuleFiles(project.folderPath).files
      : listProjectRuleFiles(project.folderPath);
    return {
      status: 200,
      data: {
        project: {
          id: project.id,
          name: project.name,
          folderPath: project.folderPath,
          trusted,
        },
        ruleFileCount: files.length,
        rulesActive: trusted && files.length > 0,
        files: files.map((file) => relativeRulePath(project.folderPath, file)),
      },
    };
  }

  const chatMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)$/);
  if (chatMatch) {
    const chatId = chatMatch[1];
    if (method === 'GET') {
      const chat = await store.getChat(chatId);
      if (!chat) return notFound('Chat not found');
      const source = chat.forkedFrom ? await store.getChat(chat.forkedFrom) : null;
      return {
        status: 200,
        data: {
          id: chat.id,
          projectId: chat.projectId ?? null,
          userId: chat.userId,
          title: chat.title,
          agentId: chat.agentId,
          createdAt: chat.createdAt,
          updatedAt: chat.updatedAt,
          isPinned: chat.isPinned,
          systemPrompt: chat.systemPrompt,
          pinnedRefs: chat.pinnedRefs,
          forkedFrom: source ? { chatId: source.id, title: source.title } : null,
        },
      };
    }
    if (method === 'DELETE') {
      const lease = tryChatLock(chatId);
      if (!lease) return chatBusyResponse();
      try {
        if (searchParams.get('onlyIfEmpty') === '1') {
          const deleted = await store.deleteChatIfEmpty(chatId);
          return {
            status: 200,
            data: { success: true, deleted, chatId },
          };
        }
        const ok = await store.deleteChat(chatId);
        if (!ok) return notFound('Chat not found');
        return {
          status: 200,
          data: {
            success: true,
            message: '删除成功',
            chatId,
          },
        };
      } finally {
        lease.release();
      }
    }
  }

  const chatPinMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/pin$/);
  if (chatPinMatch && method === 'PUT') {
    const chatId = chatPinMatch[1];
    const payload = toRecord(request.body);
    const lease = tryChatLock(chatId);
    if (!lease) return chatBusyResponse();
    let updated;
    try {
      updated = await store.updateChat(chatId, { isPinned: Boolean(payload.isPinned) });
    } finally {
      lease.release();
    }
    if (!updated) return notFound('Chat not found');
    return {
      status: 200,
      data: {
        success: true,
        chatId,
        isPinned: updated.isPinned,
        message: updated.isPinned ? '已置顶' : '已取消置顶',
      },
    };
  }

  const chatSettingsMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/settings$/);
  if (chatSettingsMatch && method === 'PATCH') {
    const chatId = chatSettingsMatch[1];
    const payload = toRecord(request.body);
    let projectIdUpdate: string | null | undefined;
    if ('projectId' in payload) {
      if (!getResolvedHostTools().projects.capability) {
        return { status: 403, data: { detail: 'Projects are disabled for this product' } };
      }
      if (payload.projectId === null) {
        projectIdUpdate = null;
      } else if (typeof payload.projectId === 'string' && payload.projectId) {
        const project = toolRouter.projectRegistry?.get(payload.projectId);
        if (!project) {
          return badRequest(`项目不存在：${payload.projectId}`);
        }
        projectIdUpdate = payload.projectId;
      } else {
        return badRequest('projectId 必须是项目 id 字符串或 null');
      }
    }
    let titleUpdate: string | undefined;
    if (typeof payload.title === 'string') {
      const trimmed = payload.title.trim();
      if (!trimmed) return badRequest('标题不能为空');
      titleUpdate = trimmed;
    }
    const lease = tryChatLock(chatId);
    if (!lease) return chatBusyResponse();
    let updated;
    try {
      updated = await store.updateChat(chatId, {
        title: titleUpdate,
        titleSource: titleUpdate !== undefined ? 'user' : undefined,
        systemPrompt: typeof payload.systemPrompt === 'string' ? payload.systemPrompt : undefined,
        pinnedRefs: Array.isArray(payload.pinnedRefs) ? payload.pinnedRefs : undefined,
        projectId: projectIdUpdate,
      });
    } finally {
      lease.release();
    }
    if (!updated) return notFound('Chat not found');
    if (titleUpdate !== undefined) {
      broadcast?.('chat-title-updated', {
        chatId,
        title: updated.title,
      });
    }
    return {
      status: 200,
      data: {
        id: updated.id,
        projectId: updated.projectId,
        userId: updated.userId,
        title: updated.title,
        agentId: updated.agentId,
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
        isPinned: updated.isPinned,
        systemPrompt: updated.systemPrompt,
        pinnedRefs: updated.pinnedRefs,
      },
    };
  }

  const messageListMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/messages$/);
  if (messageListMatch && method === 'GET') {
    const chatId = messageListMatch[1];
    const limit = parsePositiveIntParam(searchParams.get('limit'), 200);
    const records = await store.listMessages(chatId, limit);
    const messages = records.map((item) => {
      const agentId = persistedAgentIdFromMetadata(item.messageMetadata);
      return {
        id: item.id,
        chatId: item.chatId,
        role: item.role === 'tool' ? 'assistant' : item.role,
        content: item.content,
        createdAt: item.createdAt,
        messageMetadata: item.messageMetadata,
        ...(agentId ? { agentId } : {}),
      };
    });
    const interrupted = detectInterruptedTurn({
      turnActive: (await store.getTurnActive(chatId)) !== null,
      streamActive: getActiveCoreLoopStreamId(chatId) !== undefined,
      lastMessageRole: records[0]?.role ?? null,
    });
    return {
      status: 200,
      data: {
        messages,
        interrupted,
        pagination: {
          limit,
          cursor: null,
          hasMore: false,
        },
      },
    };
  }

  const liveStreamMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/live-stream$/);
  if (liveStreamMatch && method === 'GET') {
    const chatId = liveStreamMatch[1];
    const live = getLiveStream(chatId);
    if (!live) {
      return { status: 200, data: { active: false } };
    }
    return {
      status: 200,
      data: {
        active: true,
        status: live.status,
        content: live.content,
        executedActions: live.executedActions,
        timeline: live.timeline,
        children: live.children,
      },
    };
  }

  const chatCancelMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/cancel$/);
  if (chatCancelMatch && method === 'POST') {
    const chatId = chatCancelMatch[1];
    const supervisor = getSidecarSupervisor();
    const streamId = getActiveCoreLoopStreamId(chatId);
    if (!streamId || !supervisor) {
      return { status: 409, data: { success: false, reason: 'no_active_turn' } };
    }
    await supervisor.cancelChat(streamId);
    return { status: 200, data: { success: true } };
  }

  const compactMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/compact$/);
  if (compactMatch && method === 'POST') {
    const chatId = decodeURIComponent(compactMatch[1]);
    const chat = await store.getChat(chatId);
    if (!chat) return { status: 404, data: { detail: 'chat not found' } };
    const body = toRecord(request.body);
    const focus =
      typeof body.focus === 'string' && body.focus.trim() ? body.focus.trim() : undefined;
    const keepHeadTurns =
      typeof body.keepHeadTurns === 'number' && Number.isInteger(body.keepHeadTurns)
        ? body.keepHeadTurns
        : undefined;
    const keepTailMessages =
      typeof body.keepTailMessages === 'number' && Number.isInteger(body.keepTailMessages)
        ? body.keepTailMessages
        : undefined;

    const supervisor = getSidecarSupervisor();
    const activeStreamId = getActiveCoreLoopStreamId(chatId);
    if (activeStreamId && supervisor) {
      const queued = await supervisor.compactChat(activeStreamId, {
        focus,
        keepHeadTurns,
        keepTailMessages,
      });
      return {
        status: 200,
        data: {
          compacted: 0,
          queuedOnActiveTurn: queued,
          compactionEpoch: getSessionCompactionEpoch(chatId),
        },
      };
    }

    if (supervisor) {
      const activeRecordId = (await store.getChatRecordId(chatId)) ?? chatId;
      const llm = resolveRuntimeLlmSettings(await store.getLlmSettings());
      const rpcRes = await supervisor.sessionCompact({
        recordId: activeRecordId,
        focus,
        keepHeadTurns,
        keepTailMessages,
        ...(llm?.provider ? { provider: llm.provider } : {}),
        ...(llm?.model ? { model: llm.model } : {}),
        ...(llm?.apiKey ? { apiKey: llm.apiKey } : {}),
        ...(llm?.baseUrl ? { baseUrl: llm.baseUrl } : {}),
      });
      if (rpcRes && rpcRes.recordExists) {
        if (rpcRes.compacted > 0) {
          await store.replaceChatMessages(
            chatId,
            rpcRes.messages
              .filter((m) => m.role === 'user' || m.role === 'assistant')
              .map((m) => ({
                role: m.role as 'user' | 'assistant',
                content: m.content,
              })),
          );
          const epoch = bumpSessionCompactionEpoch(chatId);
          return {
            status: 200,
            data: {
              compacted: rpcRes.compacted,
              preTokens: rpcRes.preTokens,
              postTokens: rpcRes.postTokens,
              preBytes: rpcRes.preBytes,
              postBytes: rpcRes.postBytes,
              summaryText: rpcRes.summaryText ?? '',
              compactionEpoch: epoch,
            },
          };
        }
        return {
          status: 200,
          data: {
            compacted: 0,
            preTokens: rpcRes.preTokens,
            postTokens: rpcRes.postTokens,
            preBytes: rpcRes.preBytes,
            postBytes: rpcRes.postBytes,
            compactionEpoch: getSessionCompactionEpoch(chatId),
          },
        };
      }
    }

    const plan = compactHistory(await historyTurns(chatId));
    if (!plan) {
      return {
        status: 200,
        data: { compacted: 0, compactionEpoch: getSessionCompactionEpoch(chatId) },
      };
    }
    await store.deleteMessagesFrom(chatId, plan.deleteFromId);
    for (const write of plan.writes) {
      await store.addMessage(chatId, write.role, write.content, write.messageMetadata);
    }
    const epoch = bumpSessionCompactionEpoch(chatId);
    return {
      status: 200,
      data: { compacted: plan.compacted, compactionEpoch: epoch },
    };
  }

  const contextStatusMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/context-status$/);
  if (contextStatusMatch && method === 'GET') {
    const chatId = decodeURIComponent(contextStatusMatch[1]);
    const chat = await store.getChat(chatId);
    if (!chat) return { status: 404, data: { detail: 'chat not found' } };
    const llm = resolveRuntimeLlmSettings(await store.getLlmSettings());
    const supervisor = getSidecarSupervisor();
    const activeRecordId = (await store.getChatRecordId(chatId)) ?? chatId;
    const rpcStatus = supervisor
      ? await supervisor.sessionContextStatus({
          recordId: activeRecordId,
          ...(llm?.model ? { model: llm.model } : {}),
          ...(llm?.provider ? { provider: llm.provider } : {}),
          ...(llm?.baseUrl ? { baseUrl: llm.baseUrl } : {}),
        })
      : null;

    const uiMessages = await store.listMessages(chatId);
    let lastPromptTokens = 0;
    let lastCachedTokens = 0;
    let lastCacheCreationTokens = 0;
    for (const msg of uiMessages) {
      if (msg.role !== 'assistant' || !msg.messageMetadata) continue;
      try {
        const meta = JSON.parse(msg.messageMetadata) as {
          usage?: {
            promptTokens?: number;
            cachedPromptTokens?: number;
            cacheCreationTokens?: number;
          };
          turnUsage?: {
            promptTokens?: number;
            cachedPromptTokens?: number;
            cacheCreationTokens?: number;
          };
        };
        const persistedUsage = meta?.usage ?? meta?.turnUsage;
        if (persistedUsage) {
          lastPromptTokens = Number(persistedUsage.promptTokens ?? 0);
          lastCachedTokens = Number(persistedUsage.cachedPromptTokens ?? 0);
          lastCacheCreationTokens = Number(persistedUsage.cacheCreationTokens ?? 0);
          break;
        }
      } catch {
        // Ignore malformed metadata JSON.
      }
    }

    const fallbackBytes = uiMessages.reduce(
      (sum, m) => sum + Buffer.byteLength(m.content || '', 'utf8') + 64,
      0,
    );
    const fallbackTokens = Math.ceil(fallbackBytes / 3.5);
    const maxRequestBytes =
      Number(process.env.STEERABLE_MAX_REQUEST_BYTES || 0) > 0
        ? Number(process.env.STEERABLE_MAX_REQUEST_BYTES)
        : 4_194_304;

    return {
      status: 200,
      data: {
        chatId,
        recordId: activeRecordId,
        estimatedTokens: rpcStatus?.recordExists
          ? rpcStatus.estimatedTokens
          : fallbackTokens,
        maxContextTokens: rpcStatus?.maxContextTokens ?? 131_072,
        estimatedBytes: rpcStatus?.recordExists ? rpcStatus.estimatedBytes : fallbackBytes,
        maxRequestBytes: rpcStatus?.maxRequestBytes ?? maxRequestBytes,
        promptTokens: lastPromptTokens,
        cachedPromptTokens: lastCachedTokens,
        cacheCreationTokens: lastCacheCreationTokens,
        compactionCount: rpcStatus?.compactionCount ?? 0,
        compactionEpoch: getSessionCompactionEpoch(chatId),
      },
    };
  }

  const forkMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/fork$/);
  if (forkMatch && method === 'POST') {
    return await forkChat(ctx, forkMatch[1], request.body);
  }

  const rewindMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/rewind$/);
  if (rewindMatch && method === 'POST') {
    const chatId = rewindMatch[1];
    const chat = await store.getChat(chatId);
    if (!chat) return { status: 404, data: { detail: 'chat not found' } };
    const cut = rewindFrom(await historyTurns(chatId));
    if (!cut) return { status: 200, data: { removed: 0 } };
    const removed = await store.deleteMessagesFrom(chatId, cut.deleteFromId);
    return { status: 200, data: { removed } };
  }

  if (method === 'POST' && /^\/api\/v2\/chats\/[^/]+\/suggest-replies$/.test(pathname)) {
    return {
      status: 200,
      data: { suggestions: [] },
    };
  }

  if (method === 'POST' && /^\/api\/v2\/chats\/[^/]+\/messages\/feedback$/.test(pathname)) {
    return {
      status: 200,
      data: { success: true, message: 'ok', feedback: 'like' },
    };
  }

  if (
    method === 'POST' &&
    /^\/api\/v2\/chats\/[^/]+\/messages\/[^/]+\/local-exec-result$/.test(pathname)
  ) {
    return {
      status: 200,
      data: { success: true, message: 'saved' },
    };
  }

  if (
    method === 'GET' &&
    /^\/api\/v2\/chats\/[^/]+\/messages\/[^/]+\/variants$/.test(pathname)
  ) {
    return {
      status: 200,
      data: {
        messageId: randomUUID(),
        activeVariantId: null,
        variantsLocked: true,
        variantsCount: 1,
        variants: [],
      },
    };
  }

  if (
    method === 'POST' &&
    /^\/api\/v2\/chats\/[^/]+\/messages\/[^/]+\/select-variant$/.test(pathname)
  ) {
    return {
      status: 200,
      data: {
        success: true,
        messageId: randomUUID(),
        activeVariantId: randomUUID(),
        activeVariantIndex: 0,
        variantsCount: 1,
        variantsLocked: true,
        content: '',
      },
    };
  }

  if (method === 'POST' && pathname === '/api/v2/local/open-path') {
    const payload = toRecord(request.body);
    const target = typeof payload.path === 'string' ? payload.path.trim() : '';
    if (!target || !path.isAbsolute(target)) {
      return { status: 400, data: { detail: 'absolute path is required' } };
    }
    const reveal = payload.reveal === true;
    const openError = reveal ? await shellRevealPath(target) : await shellOpenPath(target);
    if (openError) {
      return { status: 200, data: { success: false, error: openError } };
    }
    return { status: 200, data: { success: true } };
  }

  if (method === 'GET' && pathname === '/api/v2/local/download') {
    return handleLocalFileDownload(
      ctx,
      searchParams.get('chatId') ?? '',
      searchParams.get('path') ?? '',
    );
  }

  if (method === 'POST' && pathname === '/api/v2/local/resolve-paths') {
    const payload = toRecord(request.body);
    const candidates = Array.isArray(payload.candidates)
      ? payload.candidates.filter((item): item is string => typeof item === 'string')
      : [];
    if (candidates.length === 0) {
      return { status: 200, data: { resolved: [] } };
    }
    const chatId = typeof payload.chatId === 'string' ? payload.chatId : '';
    const baseDir = chatId ? await resolveChatWorkspaceRoot(chatId) : os.homedir();
    const resolved = await resolveMentionedPaths({ candidates, baseDir });
    return { status: 200, data: { resolved } };
  }

  return null;
}

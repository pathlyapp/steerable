import { AsyncLocalStorage } from 'node:async_hooks';
import { getUserDataDir } from '../runtime.js';
import {
  acquireChatWriteLock,
  ChatBusyError,
} from '../storage/process-locks.js';
import type { HeldWriteLease } from '../storage/write-lease.js';
import {
  getSidecarSupervisor,
  llmService,
  whenSidecarSupervisor,
} from '../llm/index.js';
import {
  getActiveCoreLoopStreamId,
  toTurnTool,
} from './coreloop-stream.js';
import {
  buildGoalContinuationPrompt,
  shouldContinueGoal,
} from './goal-continuation-helper.js';
import {
  buildAmbientDelegateRoster,
  buildMentionDelegateRoster,
  BUILTIN_SUBAGENT_PROFILES,
  mergeTurnSubagentParam,
} from './subagent-profiles.js';
import { resolveMentionedAgentIds } from './mention-targets.js';
import type { ScopedStore } from '../storage/scoped-store.js';
import { isToolAllowed } from './agent-capability.js';
import {
  resolveAsrBinding,
  resolveConnectionSettings,
  resolveEmbeddingBinding,
  resolveImageGenBinding,
  resolveTtsBinding,
  resolveVisionBinding,
  withResolvedApiKey,
  type LlmSettingsDocument,
} from '../storage/llm-settings.js';
import {
  AsrService,
  EmbeddingService,
  executeEmbedTextTool,
  executeGenerateImageTool,
  executeInspectVisualTool,
  executeSynthesizeSpeechTool,
  executeTranscribeAudioTool,
  ImageGenService,
  TtsService,
  VisionInspectService,
} from '../capabilities/index.js';
import { ToolRouter } from '../tool-router.js';
import { allowEgressForBaseUrl } from '../sidecar/egress-proxy.js';
import type { ResolvedAsk } from '../sidecar/reverse-ask-user.js';
import {
  isProductLlmLocked,
  resolveRuntimeLlmSettings,
  resolveTurnChatMode,
} from '../host-tools-runtime.js';
import { HookRunner } from '../hooks/index.js';
import { SchedulerService } from '../scheduler/index.js';
import type { ForcedMcpTool } from './prompt-builder.js';
import {
  planRegenerateTruncate,
  resolveEditUserMessageContext,
  resolveRegenerateContext,
  resolveRegenerateForkOrdinal,
} from './regenerate-helper.js';
import {
  checkManualRetryReconciliationGate,
  resumableTurn,
} from './resumable-turn.js';
import { ensureChatWorkspace } from '../project-home.js';
import type { TaskService } from './task-service.js';
import type { StoredTurn } from './history-edit.js';
import { matchPackBackendRoute } from './pack-backend-routes.js';
import { invokePackHttpRoute } from '../host/http-routes.js';
import {
  LOCAL_DEFAULT_PRINCIPAL,
  parseOriginChannel,
  type Principal,
} from '../auth/index.js';
import {
  beginTurnSecurityContext,
  endTurnSecurityContext,
} from './turn-security-context.js';
import { ensurePhase9Store } from '../storage/fde-fallback.js';
import { MemoryStore } from '../memory/store.js';
import {
  MEMORY_PROPOSE_TOOL_NAME,
  MEMORY_TOOL_NAME_SET,
  MEMORY_WRITE_TOOL_NAME_SET,
} from '../memory/tools.js';
import {
  ModelCatalogSyncService,
  resolveModelCatalogCachePath,
  resolveModelCatalogOverridesPath,
} from './model-catalog-sync.js';
import {
  fallbackResponse,
  readCompletionStatus,
  readRetryNotice,
  readTurnFailureInfo,
  sse,
  sseData,
  toRecord,
  type ChatWakeTrigger,
  type LocalBackendBroadcast,
  type LocalBackendRawResponse,
  type LocalBackendRequest,
  type LocalBackendResponse,
  type ResolvedChatProject,
  type StreamEmit,
  type StreamOptions,
  type StreamResult,
  type WakeResult,
} from './router-helpers.js';
import { handleGovernanceHttpRoute } from './router-governance-routes.js';
import { handleSessionHttpRoute } from './router-session-routes.js';
import { handleMcpHttpRoute } from './router-mcp-routes.js';
import { handleSkillsAgentsHttpRoute } from './router-skills-agents-routes.js';
import { handleScheduleHooksHttpRoute } from './router-schedule-hooks-routes.js';
import { handleLlmHttpRoute } from './router-llm-routes.js';
import { handleSettingsDiagnosticsHttpRoute } from './router-settings-diagnostics-routes.js';
import {
  buildConversationMessages,
  cleanUserMessage,
  resolveTurnAgents,
} from './router-conversation-context.js';
import { executeCoreLoopTurn } from './router-turn-runner.js';

export type {
  ChatWakeTrigger,
  LocalBackendBroadcast,
  LocalBackendRawResponse,
  LocalBackendRequest,
  LocalBackendResponse,
  StreamEmit,
  StreamOptions,
  StreamResult,
  WakeResult,
};

export {
  readCompletionStatus,
  readRetryNotice,
  readTurnFailureInfo,
};

export class LocalBackendRouter {
  private readonly defaultStore: ScopedStore;
  private readonly storeContext = new AsyncLocalStorage<ScopedStore>();
  private readonly resolveStore: (principal?: Principal) => ScopedStore;
  private readonly broadcast: LocalBackendBroadcast | null;
  private readonly taskService: TaskService | null;
  private schedulerService: SchedulerService | null = null;
  private fallbackHookRunner: HookRunner | null = null;
  private readonly modelCatalogSync: ModelCatalogSyncService;
  private readonly imageGenService: ImageGenService;
  private readonly visionInspectService: VisionInspectService;
  private readonly embeddingService: EmbeddingService;
  private readonly asrService: AsrService;
  private readonly ttsService: TtsService;
  private imageGenConfigured = false;
  private visionConfigured = false;
  private embeddingConfigured = false;
  private asrConfigured = false;
  private ttsConfigured = false;
  private takeAskReplay: ((chatId: string) => ResolvedAsk | undefined) | null = null;
  private readonly activeTurnRuns = new Map<
    string,
    { abort: AbortController; done: Promise<void> }
  >();

  constructor(
    private readonly toolRouter: ToolRouter,
    options: {
      store: ScopedStore;
      resolveStore?: (principal?: Principal) => ScopedStore;
      broadcast?: LocalBackendBroadcast;
      taskService?: TaskService;
      modelCatalogSync?: ModelCatalogSyncService;
      imageGenService?: ImageGenService;
      visionInspectService?: VisionInspectService;
      embeddingService?: EmbeddingService;
      asrService?: AsrService;
      ttsService?: TtsService;
    },
  ) {
    this.defaultStore = options.store;
    this.resolveStore = options.resolveStore ?? (() => options.store);
    this.broadcast = options.broadcast ?? null;
    this.taskService = options.taskService ?? null;
    this.imageGenService = options.imageGenService ?? new ImageGenService();
    this.visionInspectService = options.visionInspectService ?? new VisionInspectService();
    this.embeddingService = options.embeddingService ?? new EmbeddingService();
    this.asrService = options.asrService ?? new AsrService();
    this.ttsService = options.ttsService ?? new TtsService();
    this.modelCatalogSync =
      options.modelCatalogSync ??
      new ModelCatalogSyncService({
        cachePath: resolveModelCatalogCachePath(getUserDataDir()),
        overridesPath: resolveModelCatalogOverridesPath(getUserDataDir()),
        getSettings: async () => (await this.defaultStore.getLlmSettingsDocument?.())?.catalogSync,
        onUpdated: async ({ cachePath, overridesPath }) => {
          const supervisor = await whenSidecarSupervisor();
          if (supervisor) {
            await supervisor
              .call('catalog.reload', { cachePath, overridesPath }, { timeoutMs: 10_000 })
              .catch(() => {});
          }
        },
      });
    (this.toolRouter as ToolRouter & { setPhase9Store?: (s: ScopedStore) => void }).setPhase9Store?.(
      options.store,
    );
    (this.toolRouter as ToolRouter & {
      setImageGenHost?: (
        host: {
          isConfigured: () => boolean;
          execute: (
            args: Record<string, unknown>,
            ctx: { projectRoot: string | null; chatId?: string; signal?: AbortSignal },
          ) => Promise<unknown>;
        } | null,
      ) => void;
    }).setImageGenHost?.({
      isConfigured: () => this.imageGenConfigured,
      execute: async (args, ctx) => {
        const doc = await this.store.getLlmSettingsDocument?.();
        return await executeGenerateImageTool(args, {
          document: doc,
          service: this.imageGenService,
          userDataDir: getUserDataDir(),
          projectRoot: ctx.projectRoot,
          chatId: ctx.chatId,
          signal: ctx.signal,
        });
      },
    });
    (this.toolRouter as ToolRouter & {
      setVisionHost?: (
        host: {
          isConfigured: () => boolean;
          execute: (
            args: Record<string, unknown>,
            ctx: {
              projectRoot: string | null;
              additionalReadRoots?: readonly string[] | null;
              signal?: AbortSignal;
            },
          ) => Promise<unknown>;
        } | null,
      ) => void;
    }).setVisionHost?.({
      isConfigured: () => this.visionConfigured,
      execute: async (args, ctx) => {
        const doc = await this.store.getLlmSettingsDocument?.();
        return await executeInspectVisualTool(args, {
          document: doc,
          service: this.visionInspectService,
          projectRoot: ctx.projectRoot,
          additionalReadRoots: ctx.additionalReadRoots,
          signal: ctx.signal,
        });
      },
    });
    (this.toolRouter as ToolRouter & {
      setEmbeddingHost?: ToolRouter['setEmbeddingHost'];
    }).setEmbeddingHost?.({
      isConfigured: () => this.embeddingConfigured,
      execute: async (args, ctx) => {
        const doc = await this.store.getLlmSettingsDocument?.();
        return await executeEmbedTextTool(args, {
          document: doc,
          service: this.embeddingService,
          signal: ctx.signal,
        });
      },
    });
    (this.toolRouter as ToolRouter & {
      setAsrHost?: ToolRouter['setAsrHost'];
    }).setAsrHost?.({
      isConfigured: () => this.asrConfigured,
      execute: async (args, ctx) => {
        const doc = await this.store.getLlmSettingsDocument?.();
        return await executeTranscribeAudioTool(args, {
          document: doc,
          service: this.asrService,
          projectRoot: ctx.projectRoot,
          additionalReadRoots: ctx.additionalReadRoots,
          signal: ctx.signal,
        });
      },
    });
    (this.toolRouter as ToolRouter & {
      setTtsHost?: ToolRouter['setTtsHost'];
    }).setTtsHost?.({
      isConfigured: () => this.ttsConfigured,
      execute: async (args, ctx) => {
        const doc = await this.store.getLlmSettingsDocument?.();
        return await executeSynthesizeSpeechTool(args, {
          document: doc,
          service: this.ttsService,
          userDataDir: getUserDataDir(),
          projectRoot: ctx.projectRoot,
          chatId: ctx.chatId,
          signal: ctx.signal,
        });
      },
    });
    void this.syncImageGenFlag(options.store);
    const goals = (this.toolRouter as ToolRouter & {
      goals?: () => { onChange(listener: (chatId: string, goal: unknown) => void): () => void };
    }).goals?.();
    goals?.onChange((chatId, goal) => {
      this.broadcast?.('goal-changed', { chatId, goal });
    });
  }

  setScheduler(service: SchedulerService | null): void {
    this.schedulerService = service;
  }

  private getHookRunner(): HookRunner {
    if (this.toolRouter.hookRunner) return this.toolRouter.hookRunner;
    if (!this.fallbackHookRunner) {
      this.fallbackHookRunner = new HookRunner({
        resolveProjectForChat: async (chatId) => {
          const chat = await this.store.getChat(chatId);
          if (!chat?.projectId || !this.toolRouter.projectRegistry) return null;
          const proj = this.toolRouter.projectRegistry.get(chat.projectId);
          if (!proj) return null;
          return {
            id: proj.id,
            folderPath: proj.folderPath,
            trusted: this.toolRouter.projectRegistry.isTrusted(proj.id),
          };
        },
        invokeMcpTool: async ({ server, tool, arguments: toolArgs }) => {
          const registry = this.toolRouter.mcpRegistry;
          if (!registry) return { success: false, error: 'MCP registry unavailable' };
          if (tool.startsWith('mcp__')) {
            const out = await this.toolRouter.execute({ name: tool, arguments: toolArgs });
            if (out && typeof out === 'object' && 'success' in (out as Record<string, unknown>)) {
              const rec = out as { success: boolean; data?: unknown; error?: string };
              return {
                success: rec.success,
                text: rec.data !== undefined ? JSON.stringify(rec.data) : undefined,
                error: rec.error,
              };
            }
            return { success: true, text: JSON.stringify(out) };
          }
          const targetServer = server
            ? registry.get(server) ??
              registry.list().find((s) => registry.serverKey(s) === server) ??
              null
            : null;
          if (!targetServer) {
            return { success: false, error: `MCP server not found: ${server ?? '(unspecified)'}` };
          }
          const token = `mcp__${registry.serverKey(targetServer)}__${tool}`;
          const out = await this.toolRouter.execute({ name: token, arguments: toolArgs });
          if (out && typeof out === 'object' && 'success' in (out as Record<string, unknown>)) {
            const rec = out as { success: boolean; data?: unknown; error?: string };
            return {
              success: rec.success,
              text: rec.data !== undefined ? JSON.stringify(rec.data) : undefined,
              error: rec.error,
            };
          }
          return { success: true, text: JSON.stringify(out) };
        },
      });
    }
    return this.fallbackHookRunner;
  }

  private getScheduler(): SchedulerService {
    if (!this.schedulerService) {
      this.schedulerService = new SchedulerService({
        store: () => this.store,
        wakeChat: async (chatId, input) => {
          const res = await this.wakeChat(chatId, input);
          return {
            started: res.started,
            reason: res.reason,
            status: res.status ?? (res.started ? 200 : 500),
          };
        },
        broadcast: this.broadcast ?? undefined,
        hookRunner: this.getHookRunner(),
      });
    }
    return this.schedulerService;
  }

  private syncCapabilityFlags(doc: LlmSettingsDocument | null | undefined): void {
    this.imageGenConfigured = Boolean(resolveImageGenBinding(doc));
    this.visionConfigured = Boolean(resolveVisionBinding(doc));
    this.embeddingConfigured = Boolean(resolveEmbeddingBinding(doc));
    this.asrConfigured = Boolean(resolveAsrBinding(doc));
    this.ttsConfigured = Boolean(resolveTtsBinding(doc));
  }

  private async syncImageGenFlag(store: ScopedStore = this.store): Promise<void> {
    try {
      const doc = await store.getLlmSettingsDocument?.();
      this.syncCapabilityFlags(doc);
    } catch {
      this.imageGenConfigured = false;
      this.visionConfigured = false;
      this.embeddingConfigured = false;
      this.asrConfigured = false;
      this.ttsConfigured = false;
    }
  }

  /** The host records each answered ask; the following tool row stores that text. */
  setAskReplay(take: (chatId: string) => ResolvedAsk | undefined): void {
    this.takeAskReplay = take;
  }

  /** Non-blocking background ETag sync for the model capability catalog. */
  async triggerBackgroundCatalogSync(): Promise<void> {
    await this.modelCatalogSync.maybeSyncInBackground();
  }

  private get store(): ScopedStore {
    return this.storeContext.getStore() ?? this.defaultStore;
  }

  /** Store selected for the active request, or the host default outside one. */
  get activeStore(): ScopedStore {
    return this.store;
  }

  async handle(request: LocalBackendRequest): Promise<LocalBackendResponse> {
    const response = await this.handleRaw(request);
    if ('kind' in response) {
      return {
        status: 406,
        data: { detail: 'binary response requires HTTP transport' },
      };
    }
    return response;
  }

  /** Dispatches an HTTP request while preserving raw binary responses from pack routes. */
  handleRaw(request: LocalBackendRequest): Promise<LocalBackendRawResponse> {
    return this.storeContext.run(
      this.resolveStore(request.principal),
      () => this.handleScoped(request),
    );
  }

  private async handleScoped(request: LocalBackendRequest): Promise<LocalBackendRawResponse> {
    const { method } = request;
    const url = new URL(request.path, 'http://local.backend');
    const pathname = url.pathname;
    const effectivePrincipal = Object.freeze({
      ...(request.principal ?? LOCAL_DEFAULT_PRINCIPAL),
    });
    const effectiveOriginChannel = parseOriginChannel(
      request.originChannel ?? request.headers?.['x-steerable-origin-channel'],
      'web',
    );

    const governanceRes = await handleGovernanceHttpRoute({
      request,
      method,
      pathname,
      searchParams: url.searchParams,
      effectivePrincipal,
      store: this.store,
      toolRouter: this.toolRouter,
      broadcast: this.broadcast,
      startGoalWake: (chatId, goal) => this.startGoalWake(chatId, goal),
    });
    if (governanceRes) return governanceRes;

    const sessionRes = await handleSessionHttpRoute({
      request,
      method,
      pathname,
      searchParams: url.searchParams,
      store: this.store,
      toolRouter: this.toolRouter,
      taskService: this.taskService,
      broadcast: this.broadcast,
      tryChatLock: (chatId) => this.tryChatLock(chatId),
      historyTurns: (chatId) => this.historyTurns(chatId),
      resolveChatProject: (chatId) => this.resolveChatProject(chatId),
      resolveChatWorkspaceRoot: (chatId) => this.resolveChatWorkspaceRoot(chatId),
    });
    if (sessionRes) return sessionRes;

    const mcpRes = await handleMcpHttpRoute({
      request,
      method,
      pathname,
      toolRouter: this.toolRouter,
      broadcast: this.broadcast,
    });
    if (mcpRes) return mcpRes;

    const skillsAgentsRes = await handleSkillsAgentsHttpRoute({
      request,
      method,
      pathname,
      searchParams: url.searchParams,
      store: this.store,
      toolRouter: this.toolRouter,
    });
    if (skillsAgentsRes) return skillsAgentsRes;

    const scheduleHooksRes = await handleScheduleHooksHttpRoute({
      request,
      method,
      pathname,
      searchParams: url.searchParams,
      store: this.store,
      toolRouter: this.toolRouter,
      getScheduler: () => this.getScheduler(),
    });
    if (scheduleHooksRes) return scheduleHooksRes;

    const llmRes = await handleLlmHttpRoute({
      request,
      method,
      pathname,
      searchParams: url.searchParams,
      store: this.store,
      modelCatalogSync: this.modelCatalogSync,
      imageGenService: this.imageGenService,
      visionInspectService: this.visionInspectService,
      embeddingService: this.embeddingService,
      asrService: this.asrService,
      ttsService: this.ttsService,
      settingsForConnection: (connectionId) => this.settingsForConnection(connectionId),
      syncCapabilityFlags: (doc) => this.syncCapabilityFlags(doc),
    });
    if (llmRes) return llmRes;

    const settingsDiagnosticsRes = await handleSettingsDiagnosticsHttpRoute({
      request,
      method,
      pathname,
      searchParams: url.searchParams,
      store: this.store,
      setImageGenConfigured: (configured) => {
        this.imageGenConfigured = configured;
      },
    });
    if (settingsDiagnosticsRes) return settingsDiagnosticsRes;

    const packMatch = matchPackBackendRoute(method, pathname);
    if (packMatch) {
      return await packMatch.route.handler({
        params: packMatch.params,
        query: url.searchParams,
        body: request.body,
        principal: effectivePrincipal,
        originChannel: effectiveOriginChannel,
        ...(request.headers ? { headers: request.headers } : {}),
      });
    }

    const packHttp = await invokePackHttpRoute(method, pathname, request.body, {
      principal: effectivePrincipal,
      originChannel: effectiveOriginChannel,
      query: Object.fromEntries(url.searchParams.entries()),
    });
    if (packHttp) return packHttp;

    return fallbackResponse(method, pathname);
  }

  private startGoalWake(
    chatId: string,
    goal: { id: string; objective: string; turns: number },
  ): void {
    void this.wakeChat(chatId, {
      trigger: 'goal',
      message: buildGoalContinuationPrompt(goal),
      sourceId: goal.id,
    }).catch((error: unknown) => {
      console.warn('[goal] chat wake failed', {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * Streams SSE events for `/send`, `/regenerate`, and `/edit` routes, pushing
   * each chunk immediately via `emit` and running post-turn Stop hooks and goal
   * continuations once the turn settles.
   */
  handleStream(
    request: LocalBackendRequest,
    emit: StreamEmit,
    options: StreamOptions = {},
  ): Promise<StreamResult> {
    return this.storeContext.run(
      this.resolveStore(request.principal),
      async () => {
        const result = await this.handleStreamScoped(request, emit, options);
        await this.continueStopHook(request, result, options);
        await this.continueActiveGoal(request, result, options);
        return result;
      },
    );
  }

  /**
   * Starts one host-initiated turn in an idle chat, then continues an active
   * goal if that turn still leaves work to do.
   */
  async wakeChat(
    chatId: string,
    input: {
      trigger: ChatWakeTrigger;
      message: string;
      sourceId: string;
    },
  ): Promise<WakeResult> {
    return this.storeContext.run(this.store, async () => {
      this.broadcast?.('chat-turn-started', {
        chatId,
        trigger: input.trigger,
        sourceId: input.sourceId,
      });
      const result = await this.handleStreamScoped(
        {
          method: 'POST',
          path: `/api/v2/chats/${encodeURIComponent(chatId)}/send`,
          body: {
            message: input.message,
            internal: true,
            trigger: input.trigger,
            sourceId: input.sourceId,
          },
        },
        () => {},
      );
      this.broadcast?.('chat-turn-finished', {
        chatId,
        trigger: input.trigger,
        sourceId: input.sourceId,
        status: result.turn?.completionStatus ?? result.status,
      });
      if (result.status === 409) return { started: false, reason: 'busy', status: result.status };
      if (result.status !== 200) return { started: false, reason: 'failed', status: result.status };
      await this.continueStopHook(
        {
          method: 'POST',
          path: `/api/v2/chats/${encodeURIComponent(chatId)}/send`,
          body: { internal: true, trigger: input.trigger, sourceId: input.sourceId },
        },
        result,
        {},
      );
      await this.continueActiveGoal(
        {
          method: 'POST',
          path: `/api/v2/chats/${encodeURIComponent(chatId)}/send`,
          body: { internal: true, trigger: input.trigger, sourceId: input.sourceId },
        },
        result,
        {},
      );
      return { started: true, status: result.status };
    });
  }

  private async continueStopHook(
    request: LocalBackendRequest,
    result: StreamResult,
    options: StreamOptions,
  ): Promise<void> {
    if (!result.turn || result.turn.completionStatus !== 'completed') return;
    if (options.signal?.aborted === true) return;
    const pathname = new URL(request.path, 'http://local.backend').pathname;
    const match = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/(?:send|run|agent)$/);
    if (!match) return;
    const chatId = decodeURIComponent(match[1]);
    const stopRes = await this.getHookRunner().runStop({
      chatId,
      workspaceRoot: result.turn.workspaceRoot ?? null,
      assistantText: result.turn.assistantText ?? '',
      completionStatus: result.turn.completionStatus,
    });
    if (!stopRes.blocked) return;
    await this.wakeChat(chatId, {
      trigger: 'hook_stop',
      message: `[Lifecycle Stop Hook] ${stopRes.reason ?? 'Please satisfy the Stop hook check before finishing.'}`,
      sourceId: 'stop-hook',
    });
  }

  private async continueActiveGoal(
    request: LocalBackendRequest,
    result: StreamResult,
    options: StreamOptions,
  ): Promise<void> {
    if (!result.turn) return;
    const pathname = new URL(request.path, 'http://local.backend').pathname;
    const match = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/(?:send|run|agent)$/);
    if (!match) return;
    const chatId = decodeURIComponent(match[1]);
    const goals = this.toolRouter.goals();
    const current = (await goals.get(chatId)).goal;
    if (!current) return;
    const recorded = await goals.recordTurn(chatId, current.id);
    if (!recorded) return;
    if (
      !shouldContinueGoal({
        phase: recorded.phase,
        completionStatus: result.turn.completionStatus,
        madeProgress: result.turn.madeProgress,
        aborted: options.signal?.aborted === true,
      })
    ) {
      return;
    }
    await this.wakeChat(chatId, {
      trigger: 'goal',
      message: buildGoalContinuationPrompt(recorded),
      sourceId: recorded.id,
    });
  }

  private async handleStreamScoped(
    request: LocalBackendRequest,
    emit: StreamEmit,
    options: StreamOptions = {},
  ): Promise<StreamResult> {
    const signal = options.signal;
    const url = new URL(request.path, 'http://local.backend');
    const pathname = url.pathname;
    const sendMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/(send|run|agent)$/);
    const regenerateMatch = pathname.match(
      /^\/api\/v2\/chats\/([^/]+)\/messages\/([^/]+)\/regenerate$/,
    );
    const editMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/messages\/([^/]+)\/edit$/);
    if (!sendMatch && !regenerateMatch && !editMatch) {
      emit(sse('error', { message: `Stream route not found: ${request.method} ${pathname}` }));
      return { status: 404 };
    }
    if (request.method !== 'POST') {
      emit(sse('error', { message: `Stream route not found: ${request.method} ${pathname}` }));
      return { status: 404 };
    }

    const chatId = sendMatch
      ? sendMatch[1]
      : regenerateMatch
        ? regenerateMatch[1]
        : editMatch![1];
    const payload = toRecord(request.body);

    let chat = await this.store.getChat(chatId);
    if (!chat) {
      const shouldAutoProvision =
        !regenerateMatch &&
        !editMatch &&
        payload.resume !== true &&
        typeof payload.message === 'string' &&
        payload.message.trim().length > 0;
      if (shouldAutoProvision) {
        const agentId =
          typeof payload.agentId === 'string' && payload.agentId.trim()
            ? payload.agentId.trim()
            : 'local-assistant';
        chat = await this.store.createChatWithId(chatId, '新对话', agentId);
        console.warn('[local-backend] stream: chat missing, auto-provisioned', {
          chatId,
          agentId,
        });
        this.broadcast?.('chat-created', { chatId, agentId });
      }
    }
    if (!chat) {
      emit(sse('error', { message: 'chat not found' }));
      return { status: 404 };
    }

    if (editMatch) {
      const running = this.activeTurnRuns.get(chatId);
      if (running) {
        running.abort.abort();
        const activeStreamId = getActiveCoreLoopStreamId(chatId);
        if (activeStreamId) {
          await getSidecarSupervisor()?.cancelChat(activeStreamId).catch(() => {});
        }
        await running.done;
      } else {
        const activeStreamId = getActiveCoreLoopStreamId(chatId);
        if (activeStreamId) {
          await getSidecarSupervisor()?.cancelChat(activeStreamId).catch(() => {});
        }
      }
    }

    const turnAbort = new AbortController();
    if (signal) {
      if (signal.aborted) turnAbort.abort();
      else signal.addEventListener('abort', () => turnAbort.abort(), { once: true });
    }
    let resolveTurnDone!: () => void;
    const turnDone = new Promise<void>((resolve) => {
      resolveTurnDone = resolve;
    });
    const turnEntry = { abort: turnAbort, done: turnDone };
    this.activeTurnRuns.set(chatId, turnEntry);
    const streamOriginChannel = parseOriginChannel(
      request.originChannel ??
        request.headers?.['x-steerable-origin-channel'] ??
        payload.originChannel,
      'web',
    );
    const turnSec = beginTurnSecurityContext({
      chatId,
      principal: request.principal ?? LOCAL_DEFAULT_PRINCIPAL,
      originChannel: streamOriginChannel,
      store: this.store,
    });

    try {
      return await this.withChatWriteLock(chatId, emit, async (lockedEmit) => {
        const isResume = !regenerateMatch && !editMatch && payload.resume === true;
        let retryOfMessageId: string | null = null;

        let userMessageText: string;
        if (editMatch) {
          const editedText = String(payload.message ?? payload.content ?? '').trim();
          if (!editedText) {
            lockedEmit(sse('error', { message: 'message is required' }));
            return { status: 400 };
          }
          if (!getSidecarSupervisor()) {
            lockedEmit(sse('error', { message: 'coreloop enabled but sidecar is not running' }));
            return { status: 503 };
          }
          const rawTargetId = editMatch[2];
          const priorMessages = (await this.store.listMessages(chatId, 200)).reverse();
          const resolution = resolveEditUserMessageContext(priorMessages, rawTargetId);
          if (!resolution.ok) {
            if (resolution.reason === 'not_found') {
              lockedEmit(sse('error', { message: 'edit target message not found' }));
              return { status: 404 };
            }
            if (resolution.reason === 'not_user') {
              lockedEmit(sse('error', { message: 'edit target message is not a user message' }));
              return { status: 400 };
            }
            lockedEmit(
              sse('error', { message: 'only the most recent user message can be edited' }),
            );
            return { status: 409 };
          }
          userMessageText = editedText;
          const supervisor = getSidecarSupervisor();
          const outcome = supervisor
            ? await supervisor.forkSession({
                recordId: (await this.store.getChatRecordId(chatId)) ?? chatId,
                beforeUserIndex: resolution.userOrdinal,
                newRecordId: `${chatId}:r${Date.now().toString(36)}`,
              })
            : null;
          if (outcome?.ok) {
            await this.store.setChatRecordId(chatId, outcome.fork.recordId);
          }
          const plan = planRegenerateTruncate(outcome);
          if (!plan.proceed) {
            lockedEmit(sse('error', { message: plan.message }));
            return { status: 409 };
          }
          await this.store.deleteMessagesFrom(chatId, resolution.targetMessageId);
        } else if (regenerateMatch) {
          if (!getSidecarSupervisor()) {
            lockedEmit(sse('error', { message: 'coreloop enabled but sidecar is not running' }));
            return { status: 503 };
          }
          const targetMessageId = regenerateMatch[2];
          const priorMessages = (await this.store.listMessages(chatId, 200)).reverse();
          const resolution = resolveRegenerateContext(priorMessages, targetMessageId);
          if (!resolution.ok) {
            lockedEmit(
              sse('error', {
                message: 'regenerate target message not found or not an assistant message',
              }),
            );
            return { status: 404 };
          }
          userMessageText = resolution.userMessageText;
          const supervisor = getSidecarSupervisor();
          const outcome = supervisor
            ? await supervisor.forkSession({
                recordId: (await this.store.getChatRecordId(chatId)) ?? chatId,
                beforeUserIndex: resolveRegenerateForkOrdinal(priorMessages, targetMessageId),
                newRecordId: `${chatId}:r${Date.now().toString(36)}`,
              })
            : null;
          if (outcome?.ok) {
            await this.store.setChatRecordId(chatId, outcome.fork.recordId);
            console.log('[local-backend] regenerate: record forked (old tail preserved)', {
              chatId,
              branchRecordId: outcome.fork.recordId,
              label: outcome.fork.label,
            });
          } else if (outcome) {
            console.log('[local-backend] regenerate: no fork', {
              chatId,
              declined: outcome.declined,
              reason: outcome.reason,
            });
          }
          const plan = planRegenerateTruncate(outcome);
          if (!plan.proceed) {
            lockedEmit(sse('error', { message: plan.message }));
            return { status: 409 };
          }
          const deleted = await this.store.deleteMessagesFrom(chatId, targetMessageId);
          console.log('[local-backend] regenerate: truncated history', {
            chatId,
            targetMessageId,
            deletedCount: deleted,
          });
        } else if (isResume) {
          const prior = await this.store.listMessages(chatId, 200);
          const lastAssistant = prior.find((m) => m.role === 'assistant');
          const reason = resumableTurn({
            turnActive: (await this.store.getTurnActive(chatId)) !== null,
            streamActive: getActiveCoreLoopStreamId(chatId) !== undefined,
            lastMessageRole: prior[0]?.role ?? null,
            lastAssistantStatus: readCompletionStatus(lastAssistant),
          });
          const lastUser = prior.find((m) => m.role === 'user');
          if (!reason || !lastUser) {
            lockedEmit(sse('error', { message: '没有可继续的回复' }));
            return { status: 409 };
          }
          const pendingRecs = await ensurePhase9Store(this.store).listPendingReconciliations(
            chatId,
          );
          const recGate = checkManualRetryReconciliationGate(pendingRecs);
          if (!recGate.allowed) {
            lockedEmit(
              sseData({
                type: 'reconciliation_required',
                reconciliationIds: recGate.reconciliationIds,
                blockingTools: recGate.blockingTools,
                message: recGate.message,
              }),
            );
            lockedEmit(
              sse('error', {
                message: recGate.message,
                reconciliationRequired: true,
                reconciliationIds: recGate.reconciliationIds,
                blockingTools: recGate.blockingTools,
              }),
            );
            return { status: 409 };
          }
          retryOfMessageId = lastAssistant?.id ?? null;
          userMessageText = lastUser.content;
          if (lastAssistant && reason !== 'interrupted') {
            try {
              await this.store.patchMessageMetadata(chatId, lastAssistant.id, {
                continuedAt: new Date().toISOString(),
                continuedReason: reason,
              });
            } catch (patchErr) {
              console.warn('[local-backend] continue: metadata patch failed', patchErr);
            }
          }
        } else {
          userMessageText = String(payload.message || '').trim();
        }

        if (!userMessageText) {
          lockedEmit(sse('error', { message: 'message is required' }));
          return { status: 400 };
        }

        const cleanedResult = await cleanUserMessage(this.toolRouter, userMessageText);
        const cleanUserMessageText = cleanedResult.cleanText;
        const forcedSkillName = cleanedResult.skillName;
        const forcedMcpToolToken = cleanedResult.mcpToolToken;
        const forcedMcpPromptToken = cleanedResult.mcpPromptToken;
        const forcedMcpPromptRemainder = cleanedResult.mcpPromptRemainder;

        const existingAssistant = (await this.store.listMessages(chatId, 200)).some(
          (m) => m.role === 'assistant',
        );
        const shouldGenerateTitle =
          !regenerateMatch &&
          !isResume &&
          !existingAssistant &&
          (chat.title === '新对话' || chat.title.trim() === '');
        const firstUserMessageForTitle = cleanUserMessageText;
        console.log('[local-backend] title-gen decision', {
          chatId,
          shouldGenerateTitle,
          currentTitle: chat.title,
          isRegenerate: !!regenerateMatch,
          existingAssistant,
        });

        let currentUserMessageId: string | undefined;
        const chatAgents = await this.store.listChatAgents();
        const mentionedAgentIds = resolveMentionedAgentIds(
          payload,
          userMessageText,
          chatAgents,
        );
        if (!regenerateMatch && !isResume) {
          const internal =
            payload.internal === true &&
            (payload.trigger === 'goal' || payload.trigger === 'loop') &&
            typeof payload.sourceId === 'string';
          const userMetadata = {
            ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
            ...(internal
              ? {
                  internal: true,
                  trigger: payload.trigger,
                  sourceId: payload.sourceId,
                }
              : {}),
          };
          const userMeta =
            Object.keys(userMetadata).length > 0 ? JSON.stringify(userMetadata) : null;
          const userMessage = await this.store.addMessage(
            chatId,
            'user',
            userMessageText,
            userMeta,
          );
          currentUserMessageId = userMessage.id;
          lockedEmit(sseData({ type: 'user_message', message: userMessage }));
        }

        const chatMode = resolveTurnChatMode(payload.mode);
        const turnAgents = await resolveTurnAgents(
          this.store,
          chatId,
          payload,
          mentionedAgentIds,
        );

        const memoryMode = await new MemoryStore(turnSec.store).getPermissionMode();
        const isForkChat = Boolean(chat.forkedFrom);
        const turnTools = this.toolRouter
          .listModelSchemas(turnAgents.capability.toolPolicy)
          .filter((schema) => {
            if (memoryMode === 'off' && MEMORY_TOOL_NAME_SET.has(schema.name)) return false;
            if (isForkChat && MEMORY_WRITE_TOOL_NAME_SET.has(schema.name)) return false;
            return chatMode !== 'plan' || schema.mode === 'read';
          })
          .map((schema) => {
            const wire = toTurnTool(schema);
            if (MEMORY_WRITE_TOOL_NAME_SET.has(schema.name) && memoryMode === 'auto') {
              return {
                ...wire,
                mode: 'auto_local',
              };
            }
            return wire;
          });

        let forcedMcpTool: ForcedMcpTool | undefined;
        if (forcedMcpToolToken) {
          const resolved =
            this.toolRouter.mcpRegistry?.findToolByToken(forcedMcpToolToken) ?? null;
          const token = resolved?.token ?? forcedMcpToolToken;
          const tokenParts = token.split('__');
          if (
            resolved &&
            !turnTools.some((t) => t.name === token) &&
            isToolAllowed(turnAgents.capability.toolPolicy, token)
          ) {
            const schema = this.toolRouter.getSchemaByName(token);
            if (schema && (chatMode !== 'plan' || schema.mode === 'read')) {
              turnTools.push(toTurnTool(schema));
            }
          }
          forcedMcpTool = {
            token,
            toolName: resolved?.toolName ?? tokenParts.slice(2).join('__'),
            serverName: resolved?.serverName ?? '',
            description: resolved?.description ?? '',
            available: turnTools.some((t) => t.name === token),
          };
        }

        const turnToolNames = turnTools.map((tool) => tool.name);
        const mentionRoster = await buildMentionDelegateRoster(
          turnAgents.delegates,
          turnToolNames,
        );
        const ambientRoster = await buildAmbientDelegateRoster(chatAgents, turnToolNames, {
          excludeAgentIds: [
            ...mentionRoster.map((row) => row.agentId),
            ...(turnAgents.parent ? [turnAgents.parent.id] : []),
          ],
          reservedProfileNames: [
            ...Object.keys(BUILTIN_SUBAGENT_PROFILES),
            ...mentionRoster.map((row) => row.profileName),
          ],
        });

        const { systemPrompt, messages, skillContext, activeGoalObjective, polluted } =
          await buildConversationMessages(
            {
              store: this.store,
              toolRouter: this.toolRouter,
              getHookRunner: () => this.getHookRunner(),
              resolveChatProject: (id) => this.resolveChatProject(id),
              resolveChatWorkspaceRoot: (id) => this.resolveChatWorkspaceRoot(id),
            },
            {
              chatId,
              latestUserMessage: cleanUserMessageText,
              payload,
              turnTools,
              turnAgents,
              forcedSkillName,
              chatMode,
              forcedMcpTool,
              currentUserMessageId,
              delegates: { mention: mentionRoster, ambient: ambientRoster },
              mcpTurnInput: {
                forcedPromptToken: forcedMcpPromptToken,
                forcedPromptRemainder: forcedMcpPromptRemainder,
                rawUserText: userMessageText,
              },
            },
          );

        return executeCoreLoopTurn(
          {
            getStore: () => this.store,
            broadcast: this.broadcast,
            getHookRunner: () => this.getHookRunner(),
            takeAskReplay: (id) => this.takeAskReplay?.(id),
            settingsForTurn: (turnPayload) => this.settingsForTurn(turnPayload),
            resolveChatProject: (id) => this.resolveChatProject(id),
            resolveChatWorkspaceRoot: (id) => this.resolveChatWorkspaceRoot(id),
          },
          {
            chatId,
            systemPrompt,
            messages: isResume ? [] : messages,
            skillContext,
            activeGoalObjective,
            polluted,
            turnTools,
            toolPolicy: turnAgents.capability.toolPolicy,
            chatMode,
            payload,
            emit: lockedEmit,
            signal: turnAbort.signal,
            shouldGenerateTitle,
            firstUserMessageForTitle,
            resume: isResume,
            retryOf: retryOfMessageId,
            subagent: mergeTurnSubagentParam(
              Object.fromEntries(mentionRoster.map((row) => [row.profileName, row.profile])),
              Object.fromEntries(ambientRoster.map((row) => [row.profileName, row.profile])),
              chatMode,
            ),
            parentAgentId: turnAgents.parent?.id ?? null,
          },
        );
      });
    } finally {
      endTurnSecurityContext(chatId, turnSec);
      if (this.activeTurnRuns.get(chatId) === turnEntry) {
        this.activeTurnRuns.delete(chatId);
      }
      resolveTurnDone();
    }
  }

  /** Resolves the bound project for `chatId`, or null when unbound or missing. */
  async resolveChatProject(chatId: string): Promise<ResolvedChatProject | null> {
    const projectId = (await this.store.getChat(chatId))?.projectId;
    if (!projectId) return null;
    const project = this.toolRouter.projectRegistry?.get(projectId);
    if (!project) return null;
    return {
      name: project.name,
      folderPath: project.folderPath,
      sourceFolders: project.sourceFolders ?? [],
    };
  }

  /** Resolves the writable root for `chatId`: bound project folder or dedicated chat workspace. */
  async resolveChatWorkspaceRoot(chatId: string): Promise<string> {
    const project = await this.resolveChatProject(chatId);
    if (project) return project.folderPath;
    return ensureChatWorkspace(chatId);
  }

  private tryChatLock(chatId: string): HeldWriteLease | null {
    try {
      return acquireChatWriteLock(getUserDataDir(), chatId);
    } catch (error) {
      if (error instanceof ChatBusyError) return null;
      throw error;
    }
  }

  private async withChatWriteLock(
    chatId: string,
    emit: StreamEmit,
    body: (emit: StreamEmit) => Promise<StreamResult>,
  ): Promise<StreamResult> {
    const lease = this.tryChatLock(chatId);
    if (!lease) {
      emit(sse('error', { code: 'chat_busy', message: '该会话正在另一个进程中运行' }));
      return { status: 409 };
    }
    let doneChunk: string | undefined;
    let result: StreamResult;
    try {
      result = await body((chunk) => {
        if (chunk === 'data: [DONE]\n\n') {
          doneChunk = chunk;
          return;
        }
        emit(chunk);
      });
    } finally {
      lease.release();
    }
    if (doneChunk) emit(doneChunk);
    return result;
  }

  private async settingsForConnection(connectionId?: string) {
    if (!connectionId || isProductLlmLocked()) {
      return resolveRuntimeLlmSettings(await this.store.getLlmSettings(isProductLlmLocked()));
    }
    const document = await this.store.getLlmSettingsDocument();
    if (!document) return resolveRuntimeLlmSettings(null);
    return withResolvedApiKey(resolveConnectionSettings(document, connectionId));
  }

  private async settingsForTurn(payload: Record<string, unknown>): Promise<{
    settings: ReturnType<typeof withResolvedApiKey>;
    connectionId?: string;
  }> {
    const requested =
      typeof payload.llmConnectionId === 'string' ? payload.llmConnectionId.trim() : '';
    const cached = withResolvedApiKey(llmService.getSettings());
    if (!requested || isProductLlmLocked()) return { settings: cached };
    const document = await this.store.getLlmSettingsDocument?.();
    const chosen = document?.connections.find(
      (connection) => connection.id === requested && connection.enabled,
    );
    if (!document || !chosen) return { settings: cached };
    const settings = withResolvedApiKey(resolveConnectionSettings(document, chosen.id));
    if (chosen.id !== document.defaultConnectionId && settings.baseUrl) {
      await allowEgressForBaseUrl(settings.baseUrl);
    }
    return { settings, connectionId: chosen.id };
  }

  private async historyTurns(chatId: string): Promise<StoredTurn[]> {
    const messages = await this.store.listMessages(chatId);
    return messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      messageMetadata: message.messageMetadata,
    }));
  }
}

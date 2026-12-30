/**
 * HostRuntime —— CS（Electron 主进程）与 BS（headless HTTP server）共享的
 * 服务装配与生命周期。
 *
 * 历史上 main.ts 与 server/index.ts 各自装配同一份服务（LocalExecutor /
 * ToolRouter / TaskService / sidecar …），两处逐行重复；BS 曾漏接
 * TaskService 导致模型退化成 local_exec_shell + nohup 的"假后台"。本模块
 * 把装配收敛为一处，两个入口只保留各自的广播机制（IPC webContents.send
 * vs SSE 总线）与生命周期（Electron app 事件 vs SIGINT/SIGTERM）。
 *
 * 这也是阶段 3 上提框架后 `@steerable/agent-shell` 的核心装配件：场景包
 * （ScenarioPack）的服务/工具贡献在 0.3 逐槽接入本模块。
 */
import { homedir } from 'node:os';
import {
  LocalExecutor,
  setDefaultExecTimeoutMs,
  type LocalExecRequest,
  type LocalExecResult,
} from '../local-executor.js';
import { LocalScriptRegistry } from '../local-script-registry.js';
import { TerminalManager } from '../terminal-manager.js';
import { ToolRouter } from '../tool-router.js';
import {
  McpServerRegistry,
  type McpServerEntry,
} from '../mcp-server-registry.js';
import { mcpExecutor } from '../mcp-executor.js';
import { ProjectRegistry, type ProjectRecord } from '../project-registry.js';
import { getProductConfig } from '../product-config.js';
import { LocalBackendRouter } from '../local-backend/router.js';
import { getLiveStream, recordGrantedEgress } from '../local-backend/live-stream.js';
import { WorktreeService } from '../local-backend/worktree-service.js';
import { TaskService } from '../local-backend/task-service.js';
import { LoopPtyMonitor } from '../local-backend/loop-pty-monitor.js';
import { HookRunner } from '../hooks/index.js';
import { SchedulerService } from '../scheduler/index.js';
import {
  LOCAL_SCOPE,
  closeStorage,
  getPackDbAccess,
  getScopedStore,
  initializeStorage,
  watchStorageChanges,
  type PackDbAccess,
  type PackDbParams,
  type PackDbRunResult,
  type TenantScope,
} from '../storage/driver.js';
import { subscribeChatActivity } from '../storage/chat-activity.js';
import { getUserDataDir } from '../runtime.js';
import {
  acquireInstanceLease,
  bindStorageInstance,
  type InstanceLease,
} from '../storage/process-locks.js';
import { approvalCwdFence, hostApprovalCategoryLabel } from '../sidecar/approval-label.js';
import { createApprovalBridge } from '../sidecar/reverse-approval.js';
import { createAskUserBridge } from '../sidecar/reverse-ask-user.js';
import { startHostSidecar, shutdownHostSidecar } from '../sidecar/boot.js';
import { createVisibleTerminalExec } from './visible-terminal-exec.js';
import { createJsonStore } from '../json-store.js';
import { bindWorkspaceSkillRoots, listSkillRoots } from '../local-backend/skill-loader.js';
import { collectPackExecWritableRoots } from '../local-backend/pack-turn-hooks.js';
import { getChatAttachmentsDir } from '../attachments.js';
import { ensureChatWorkspace, ensureWritableRoots } from '../project-home.js';
import { ensureCodeScratchDir } from '../code-scratch.js';
import {
  extractSuggestedDirectoryGrant,
  grantChatDirectories,
  listChatGrantedDirectories,
} from '../local-backend/session-directory-grants.js';
import { recordInsightTurn } from '../insights/record.js';
import { llmService } from '../llm/index.js';
import { isProductLlmLocked, resolveRuntimeLlmSettings } from '../host-tools-runtime.js';
import {
  getPackAssemblies,
  type PackAssemblyDeps,
  type PackAssemblyHandle,
} from './pack-assembly.js';
import { registerPackHttpRoutes } from './http-routes.js';
import {
  registerAgentProfiles,
  registerApplications,
  registerDeliverableVerifiers,
  registerPackDataSources,
} from '../scenario/applications.js';
import { bindHostPendingCounters } from '../local-backend/turn-security-context.js';
import {
  ExternalPackIntegrityError,
  loadVerifiedExternalPacks,
} from './external-pack-loader.js';
import { LspManager } from '../lsp/index.js';
import {
  defaultAsrService,
  defaultEmbeddingService,
  defaultTtsService,
  defaultVisionInspectService,
} from '../capabilities/index.js';
import {
  resolveAsrBinding,
  resolveEmbeddingBinding,
  resolveTtsBinding,
  resolveVisionBinding,
} from '../storage/llm-settings.js';

export interface HostRuntimeOptions {
  /** Storage ownership for this host process. Defaults to local personal use. */
  scope?: TenantScope;
  /** 面向全部用户面的事件广播（CS=所有窗口 IPC，BS=SSE 总线）。 */
  broadcast: (channel: string, payload: unknown) => void;
  /**
   * 可选的"主窗口限定"广播：CS 的 LocalBackendRouter 历史上只推主窗口
   * （title 是 nice-to-have，启动时序里没拿到主窗就静默丢）。缺省退回
   * broadcast（BS 行为）。
   */
  broadcastMain?: (channel: string, payload: unknown) => void;
  /** 是否有人能应答审批/提问（CS=有窗口，BS=有浏览器连着事件总线）。 */
  hasWindow: () => boolean;
  onLog: (line: string) => void;
  /**
   * 启动清扫 running 任务时写入的失败原因。任务流不跨进程存活，上次
   * 进程留下的 running 是崩溃/重启签名；CS/BS 措辞不同（应用/服务）。
   */
  taskSweepReason: string;
}

export interface HostRuntime {
  store: import('../storage/scoped-store.js').ScopedStore;
  localExecutor: LocalExecutor;
  localScriptRegistry: LocalScriptRegistry;
  terminalManager: TerminalManager;
  /** 包装配产物（2.3）：按产品组装根注册的包逐个装配；宿主不感知包名。 */
  packHandles: ReadonlyMap<string, PackAssemblyHandle>;
  mcpServerRegistry: McpServerRegistry;
  projectRegistry: ProjectRegistry;
  toolRouter: ToolRouter;
  worktreeService: WorktreeService;
  taskService: TaskService;
  localBackendRouter: LocalBackendRouter;
  approvalBridge: ReturnType<typeof createApprovalBridge>;
  askUserBridge: ReturnType<typeof createAskUserBridge>;
  /** 可见终端优先的 shell 执行缝（CS 的 local:exec-shell IPC 也用它）。 */
  maybeExecInTerminal: (request: LocalExecRequest) => Promise<LocalExecResult | null>;
  /**
   * 启动后台部分：任务清扫、sidecar 启动、MCP 工具列表刷新、终端预热。
   * 不阻塞调用方的就绪路径（sidecar python import 慢，竞速的回合由
   * router 回退处理）。
   */
  start(): Promise<void>;
  /** 关停：杀终端、停 mock、关 sidecar。 */
  shutdown(): Promise<void>;
}

/**
 * spill 目录作为只读根：工具输出超过内联上限时 sidecar 会把全文落到
 * ``STEERABLE_SPILL_DIR``（BS 宿主由 run-bs-server.mjs 设为
 * ``<userDataDir>/sidecar/steerable-spill``），并告诉模型去哪读全文。
 * 只把它加进 shell 沙箱而不加进文件工具读根，模型就会「读自己刚被指到的
 * 文件」而报路径越界——实测事故里正是如此。只读，不授予写入。
 *
 * 未设置该 env 时返回空表：sidecar 的回退目录是系统临时目录，把它整片
 * 开给文件工具得不偿失，那种部署继续走 shell cat。
 */
function spillReadRoots(): string[] {
  const dir = process.env.STEERABLE_SPILL_DIR?.trim();
  return dir ? [dir] : [];
}

export async function createHostRuntime(options: HostRuntimeOptions): Promise<HostRuntime> {
  const { broadcast, hasWindow, onLog } = options;
  const broadcastMain = options.broadcastMain ?? broadcast;
  await initializeStorage();
  watchStorageChanges(() => broadcast('store:changed', {}));
  // 本连接写入会话不会推动 data_version。活动时间单独广播，侧边栏据此重排。
  const unsubscribeChatActivity = subscribeChatActivity((activity) => {
    broadcast('chat-activity', activity);
  });
  const scope = options.scope ?? LOCAL_SCOPE;
  const defaultStore = getScopedStore(scope);
  let localBackendRouter: LocalBackendRouter | undefined;
  const activeScope = () => localBackendRouter?.activeStore.scope ?? scope;
  const packDb: PackDbAccess = {
    get scope() {
      return activeScope();
    },
    get<T extends Record<string, unknown>>(sql: string, params?: PackDbParams) {
      return getPackDbAccess(activeScope()).get<T>(sql, params);
    },
    all<T extends Record<string, unknown>>(sql: string, params?: PackDbParams) {
      return getPackDbAccess(activeScope()).all<T>(sql, params);
    },
    run(sql: string, params?: PackDbParams): Promise<PackDbRunResult> {
      return getPackDbAccess(activeScope()).run(sql, params);
    },
    exec(sql: string): Promise<void> {
      return getPackDbAccess(activeScope()).exec(sql);
    },
    transaction<T>(operation: (db: PackDbAccess) => Promise<T>): Promise<T> {
      return getPackDbAccess(activeScope()).transaction(() => operation(packDb));
    },
  };

  const localExecutor = new LocalExecutor();
  // 恢复设置界面里配置的"命令默认超时"（保存时由 local-backend router 即时
  // 生效，这里负责进程重启后的恢复）。
  {
    const persistedLlmSettings = await defaultStore.getLlmSettings(isProductLlmLocked());
    const runtimeLlmSettings = resolveRuntimeLlmSettings(persistedLlmSettings);
    setDefaultExecTimeoutMs(
      runtimeLlmSettings.execTimeoutSeconds
        ? runtimeLlmSettings.execTimeoutSeconds * 1000
        : null,
    );
    llmService.initialize(runtimeLlmSettings, {
      setLlmSettings: (settings) => defaultStore.setLlmSettings(settings),
    });
  }
  const localScriptRegistry = new LocalScriptRegistry();
  const terminalManager = new TerminalManager();
  // 外部 MCP 服务注册表（设置 → MCP 服务里导入），持久化到
  // userData/agent-mcp-servers.json；项目注册表同理（agent-projects.json）。
  const mcpServerRegistry = new McpServerRegistry(
    createJsonStore<{ mcpServers: McpServerEntry[] }>({
      name: 'agent-mcp-servers',
      defaults: { mcpServers: [] },
    }),
  );
  mcpServerRegistry.seedProductServers(getProductConfig().builtinMcp);
  const projectRegistry = new ProjectRegistry(
    createJsonStore<{ projects: ProjectRecord[] }>({
      name: 'agent-projects',
      defaults: { projects: [] },
    }),
  );
  bindWorkspaceSkillRoots(projectRegistry);

  // 终端输出 / 退出 / 新会话 → 广播（CS=所有窗口，BS=SSE 总线）。
  terminalManager.on('data', (sessionId: string, chunk: string) => {
    broadcast('terminal:data', { sessionId, chunk });
  });
  terminalManager.on('exit', (sessionId: string, code: number, signal: string | null) => {
    broadcast('terminal:exit', { sessionId, code, signal });
  });
  terminalManager.on('spawned', (session) => {
    broadcast('terminal:spawned', session);
  });

  const maybeExecInTerminal = createVisibleTerminalExec({
    localExecutor,
    terminalManager,
  });
  const toolRouter = new ToolRouter(
    localExecutor,
    localScriptRegistry,
    async (request: LocalExecRequest): Promise<LocalExecResult> => {
      const viaTerminal = await maybeExecInTerminal(request);
      if (viaTerminal) return viaTerminal;
      return localExecutor.executeShell(request);
    },
    mcpServerRegistry,
    projectRegistry,
  );
  const lspManager = new LspManager();
  (toolRouter as ToolRouter & { setLspManager?: (m: LspManager) => void }).setLspManager?.(
    lspManager,
  );
  toolRouter.setPhase9Store(defaultStore);
  // 4.6a/4.6b：跨 turn 后台任务 + git worktree 隔离。任务流由宿主独立驱动
  // （不绑父 turn 生命周期，见 task-service.ts 模块头）；终态经广播推到
  // 用户面任务面板。
  const resolveChatProjectRoot = async (
    chatId: string,
  ): Promise<{ name: string; folderPath: string; sourceFolders: string[] } | null> => {
    const projectId = (await defaultStore.getChat(chatId))?.projectId;
    if (!projectId) return null;
    const project = projectRegistry.get(projectId);
    return project
      ? {
          name: project.name,
          folderPath: project.folderPath,
          sourceFolders: project.sourceFolders ?? [],
        }
      : null;
  };
  // 场景包装配（2.3）：产品组装根（products/<id>/active.ts）在 import 期
  // 把包装配函数注册进 pack-assembly 注册表；这里统一装配。宿主不 import
  // 任何包代码——产品 tsc 编译单元只含自己的包（纯构建期组合）。
  const packHandles = new Map<string, PackAssemblyHandle>();
  {
    const packDeps = {
      packDb,
      listTools: () => toolRouter.listModelSchemas(),
      resolveChatProject: resolveChatProjectRoot,
      broadcast,
      registerTools: (tools) => toolRouter.registerToolContributions(tools),
      inspectVisual: async (input) => {
        const activeStore = localBackendRouter?.activeStore ?? defaultStore;
        const doc = await activeStore.getLlmSettingsDocument?.();
        const resolved = resolveVisionBinding(doc);
        if (!resolved) return null;
        const verdict = await defaultVisionInspectService.inspect({
          connection: resolved.connection,
          model: resolved.model,
          protocol: resolved.binding.protocol,
          images: input.images.map((img) => ({
            bytes: Buffer.from(img.bytes),
            mimeType: img.mimeType,
            label: img.label,
          })),
          prompt: input.prompt,
          signal: input.signal,
          timeoutMs: input.timeoutMs,
        });
        return {
          status: verdict.status,
          summary: verdict.summary,
          issues: verdict.issues,
          model: verdict.model,
          connectionId: verdict.connectionId,
        };
      },
      embedTexts: async (input) => {
        const activeStore = localBackendRouter?.activeStore ?? defaultStore;
        const doc = await activeStore.getLlmSettingsDocument?.();
        const resolved = resolveEmbeddingBinding(doc);
        if (!resolved) return null;
        const res = await defaultEmbeddingService.embed({
          connection: resolved.connection,
          model: resolved.binding.model,
          protocol: resolved.binding.protocol,
          dimensions: resolved.binding.dimensions,
          inputs: input.texts,
          signal: input.signal,
          timeoutMs: input.timeoutMs,
        });
        return {
          vectors: res.vectors,
          dimensions: res.dimensions,
          model: res.model,
          connectionId: res.connectionId,
        };
      },
      transcribeAudio: async (input) => {
        const activeStore = localBackendRouter?.activeStore ?? defaultStore;
        const doc = await activeStore.getLlmSettingsDocument?.();
        const resolved = resolveAsrBinding(doc);
        if (!resolved) return null;
        const res = await defaultAsrService.transcribe({
          connection: resolved.connection,
          model: resolved.binding.model,
          protocol: resolved.binding.protocol,
          audio: {
            bytes: Buffer.from(input.bytes),
            fileName: input.fileName,
            mimeType: input.mimeType,
          },
          language: input.language ?? resolved.binding.language,
          prompt: input.prompt,
          signal: input.signal,
          timeoutMs: input.timeoutMs,
        });
        return {
          text: res.text,
          ...(res.language ? { language: res.language } : {}),
          ...(res.durationSeconds !== undefined ? { durationSeconds: res.durationSeconds } : {}),
          model: res.model,
          connectionId: res.connectionId,
        };
      },
      synthesizeSpeech: async (input) => {
        const activeStore = localBackendRouter?.activeStore ?? defaultStore;
        const doc = await activeStore.getLlmSettingsDocument?.();
        const resolved = resolveTtsBinding(doc);
        if (!resolved) return null;
        const res = await defaultTtsService.synthesize({
          connection: resolved.connection,
          model: resolved.binding.model,
          protocol: resolved.binding.protocol,
          text: input.text,
          voice: input.voice ?? resolved.binding.voice,
          outputFormat: input.outputFormat ?? resolved.binding.outputFormat,
          speed: input.speed,
          signal: input.signal,
          timeoutMs: input.timeoutMs,
        });
        return {
          bytes: new Uint8Array(res.bytes),
          mimeType: res.mimeType,
          format: res.format,
          voice: res.voice,
          model: res.model,
          connectionId: res.connectionId,
        };
      },
      recordUsage: (input) =>
        (localBackendRouter?.activeStore ?? defaultStore).recordUsageEvent(input),
      recordInsight: (input) =>
        recordInsightTurn(localBackendRouter?.activeStore ?? defaultStore, input),
      onLog,
    } satisfies PackAssemblyDeps;
    // 包迁移容错应用（3.2）：包的 import 链可能经 llm/index 等模块提前
    // 触发 storage 单例构造（ESM 深度优先，active.ts 的注册体后于链上
    // 单例求值）——构造时注册表尚空，此处（装配前）补上已注册包迁移。
    // 幂等（按包 id 去重），注册表为空时零开销。
    for (const [packId, assemble] of getPackAssemblies()) {
      const scopedDeps: PackAssemblyDeps = {
        ...packDeps,
        registerDataSources: (items) => registerPackDataSources(packId, items),
        registerDeliverableVerifiers: (items) => registerDeliverableVerifiers(packId, items),
        registerAgentProfiles: (items) => registerAgentProfiles(packId, items),
        registerApplications: (items) => registerApplications(packId, items),
      };
      const handle = assemble(scopedDeps);
      if (handle) packHandles.set(packId, handle);
    }
  }
  for (const [packId, handle] of packHandles) {
    const routes = handle.httpRoutes?.();
    if (routes && routes.length > 0) registerPackHttpRoutes(packId, routes);
  }
  const externalPackDirsRaw = process.env.STEERABLE_PACK_DIRS?.trim();
  if (externalPackDirsRaw) {
    const paths = externalPackDirsRaw
      .split(process.platform === 'win32' ? ';' : ':')
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      const mounted = await loadVerifiedExternalPacks({
        packPaths: paths,
        publicKeyDerHex: process.env.STEERABLE_PACK_PUBLIC_KEY?.trim() || undefined,
      });
      for (const extPack of mounted.packs) {
        if (extPack.main?.tools) toolRouter.registerToolContributions(extPack.main.tools);
        if (extPack.main?.dataSources) registerPackDataSources(extPack.id, extPack.main.dataSources);
        if (extPack.main?.deliverableVerifiers) {
          registerDeliverableVerifiers(extPack.id, extPack.main.deliverableVerifiers);
        }
        if (extPack.main?.agentProfiles) {
          registerAgentProfiles(extPack.id, extPack.main.agentProfiles);
        }
        if (extPack.main?.applications) {
          registerApplications(extPack.id, extPack.main.applications);
        }
        if (extPack.main?.httpRoutes) {
          registerPackHttpRoutes(extPack.id, extPack.main.httpRoutes);
        }
      }
    } catch (err) {
      if (err instanceof ExternalPackIntegrityError) {
        onLog(`[packs] FATAL integrity failure (${err.code}): ${err.message}`);
        process.exit(err.exitCode);
      }
      throw err;
    }
  }
  const worktreeService = new WorktreeService({ resolveProject: resolveChatProjectRoot });
  const taskService = new TaskService({
    store: () => localBackendRouter?.activeStore ?? defaultStore,
    toolRouter,
    worktreeService,
    resolveChatProject: resolveChatProjectRoot,
    resolveChatWorkspaceRoot: async (chatId) => {
      const project = await resolveChatProjectRoot(chatId);
      if (project) return project.folderPath;
      return ensureChatWorkspace(chatId);
    },
    broadcast,
  });
  toolRouter.setTaskServices({ taskService, worktreeService });
  const hookRunner = new HookRunner({
    userDataDir: getUserDataDir(),
    resolveProjectForChat: async (chatId) => {
      const chat = await (localBackendRouter?.activeStore ?? defaultStore).getChat(chatId);
      if (!chat?.projectId) return null;
      const proj = projectRegistry.get(chat.projectId);
      if (!proj) return null;
      return {
        id: proj.id,
        folderPath: proj.folderPath,
        trusted: projectRegistry.isTrusted(proj.id),
      };
    },
    invokeMcpTool: async ({ server, tool, arguments: toolArgs }) => {
      if (tool.startsWith('mcp__')) {
        const entry = mcpServerRegistry.findToolByToken(tool);
        if (!entry) return { success: false, error: `MCP tool not found or disabled: ${tool}` };
        const srv = mcpServerRegistry.get(entry.serverId);
        if (!srv || !srv.enabled) return { success: false, error: `MCP server disabled: ${entry.serverName}` };
        return mcpExecutor.executeTool(mcpServerRegistry.toExecutorConfig(srv), entry.toolName, toolArgs);
      }
      const targetServer = server
        ? mcpServerRegistry.get(server) ??
          mcpServerRegistry.list().find((s) => mcpServerRegistry.serverKey(s) === server) ??
          null
        : null;
      if (!targetServer || !targetServer.enabled) {
        return { success: false, error: `MCP server not found or disabled: ${server ?? '(unspecified)'}` };
      }
      return mcpExecutor.executeTool(
        mcpServerRegistry.toExecutorConfig(targetServer),
        tool,
        toolArgs,
      );
    },
    onLog: (line) => onLog(line),
  });
  toolRouter.setHookRunner(hookRunner);

  localBackendRouter = new LocalBackendRouter(toolRouter, {
    store: defaultStore,
    resolveStore: (principal) =>
      principal
        ? getScopedStore({ tenantId: principal.tenantId, userId: principal.id })
        : defaultStore,
    taskService,
    broadcast: broadcastMain,
  });
  const schedulerService = new SchedulerService({
    store: () => localBackendRouter?.activeStore ?? defaultStore,
    lockDir: getUserDataDir(),
    wakeChat: async (chatId, input) => {
      const res = await localBackendRouter!.wakeChat(chatId, input);
      return {
        started: res.started,
        reason: res.reason,
        status: res.status ?? (res.started ? 200 : 500),
      };
    },
    broadcast: broadcastMain,
    hookRunner,
    onLog: (line) => onLog(line),
  });
  localBackendRouter.setScheduler(schedulerService);
  const loopMonitor = new LoopPtyMonitor(
    terminalManager,
    (chatId, input) => localBackendRouter!.wakeChat(chatId, input),
    (chatId, loops) => broadcastMain('loop-changed', { chatId, loops }),
  );
  toolRouter.setLoopMonitor(loopMonitor);

  // W4-1 / W8：sidecar 反向通道的审批桥与提问桥。
  const approvalBridge = createApprovalBridge({
    broadcast,
    broadcastResolved: (payload) => broadcastMain('approval:resolved', payload),
    hasWindow,
    onLog: (line) => onLog(line),
    categoryLabel: (toolName, category) => {
      const declaredLabel = toolRouter.getSchemaByName(toolName)?.approval?.label;
      return hostApprovalCategoryLabel({
        category,
        toolName,
        ...(declaredLabel ? { declaredLabel } : {}),
      });
    },
    recordEgressGrant: (prompt, decision) => {
      if (!prompt.chatId) {
        onLog('approval: egress grant has no chatId; not stored');
        return;
      }
      const live = getLiveStream(prompt.chatId);
      if (!live || live.status !== 'running') return;
      recordGrantedEgress(live, {
        requestId: prompt.requestId,
        arguments: prompt.arguments,
        kind: decision.kind,
        reason: decision.reason,
      });
    },
    blockedCommand: (toolName, args) => {
      if (toolName !== 'local_exec_shell') return null;
      const command = typeof args.command === 'string' ? args.command : '';
      return localExecutor.detectDangerousCommand(command);
    },
    outsideWorkspace: async ({ toolName, arguments: args, chatId }) => {
      if (!chatId || !localBackendRouter) return false;
      const project = await localBackendRouter.resolveChatProject(chatId);
      const workspaceRoot = project
        ? null
        : await localBackendRouter.resolveChatWorkspaceRoot(chatId);
      const granted = listChatGrantedDirectories(chatId);
      return approvalCwdFence({
        toolName,
        cwd: args.cwd,
        projectRoot: project?.folderPath ?? null,
        workspaceRoot,
        sourceFolders: [...(project?.sourceFolders ?? []), ...granted],
        home: homedir(),
      });
    },
    precheckSnippetPackages: (input) => localExecutor.filterMissingSnippetPackages(input),
    resolveSuggestedDirectoryGrant: async ({ toolName, arguments: args, chatId }) => {
      if (!chatId || !localBackendRouter) return undefined;
      const project = await localBackendRouter.resolveChatProject(chatId);
      const workspaceRoot = project
        ? project.folderPath
        : await localBackendRouter.resolveChatWorkspaceRoot(chatId);
      const writableRoots = [
        ...(project?.sourceFolders ?? []),
        ...collectPackExecWritableRoots(chatId),
        ...listChatGrantedDirectories(chatId),
      ];
      return extractSuggestedDirectoryGrant({
        toolName,
        arguments: args,
        workspaceRoot,
        writableRoots,
        homeDir: homedir(),
      });
    },
    grantChatDirectory: async (chatId, directory) => {
      await grantChatDirectories(chatId, [directory]);
    },
  });
  const askUserBridge = createAskUserBridge({
    broadcast,
    hasWindow,
    onLog: (line) => onLog(line),
  });
  localBackendRouter.setAskReplay((chatId) => askUserBridge.takeResolved(chatId));
  bindHostPendingCounters({
    pendingApprovals: () => approvalBridge.pending().length,
    pendingQuestions: () => askUserBridge.pending().length,
    clearPendingForChat: (chatId) => {
      approvalBridge.cancelForChat(chatId);
      askUserBridge.cancelForChat(chatId);
    },
  });

  let started = false;
  let instanceLease: InstanceLease | null = null;
  let warmTimer: ReturnType<typeof setTimeout> | null = null;
  let catalogSyncTimer: ReturnType<typeof setTimeout> | null = null;

  return {
    store: defaultStore,
    localExecutor,
    localScriptRegistry,
    terminalManager,
    packHandles,
    mcpServerRegistry,
    projectRegistry,
    toolRouter,
    worktreeService,
    taskService,
    localBackendRouter,
    approvalBridge,
    askUserBridge,
    maybeExecInTerminal,

    async start(): Promise<void> {
      if (started) return;
      started = true;

      instanceLease = acquireInstanceLease(getUserDataDir());
      bindStorageInstance(instanceLease.instanceId);
      // 只清扫所属进程已经退出的任务。本进程的实例锁还在，不会扫到自己。
      const sweptTasks = await defaultStore.failRunningTasks(options.taskSweepReason);
      if (sweptTasks > 0) {
        onLog(`[task] swept ${sweptTasks} stale running task(s)`);
      }
      void localExecutor.init();
      // The complete Python sidecar is mandatory. Do not report host
      // readiness or fall back to an in-process loop when it cannot start.
      await startHostSidecar({
        store: defaultStore,
        toolRouter,
        broadcast,
        resolveProjectRoot: async (chatId) =>
          localBackendRouter.resolveChatWorkspaceRoot(chatId),
        resolveMemoryWorkspaceId: async (chatId) =>
          (await localBackendRouter.resolveChatProject(chatId))?.folderPath ?? 'default',
        // 读：附件目录、源文件夹、包声明的可写根，以及只读参考面（技能根 /
        // spill 根）。凡运行时"会写进去、模型需要读回来"的目录都必须可读；
        // 否则 local_read_file 一律「路径越界」，模型只能退回 shell cat 绕行。
        // 读集合不越出模型本就能读/本就被允许写入的范围。
        resolveAdditionalReadRoots: async (chatId) => {
          const project = await localBackendRouter.resolveChatProject(chatId);
          return [
            getChatAttachmentsDir(chatId),
            ...(project?.sourceFolders ?? []),
            ...collectPackExecWritableRoots(chatId),
            ...listChatGrantedDirectories(chatId),
            // 技能根：workflows/references/templates 是只读参考，模型必须能读
            // （技能包里的版式说明曾因读不到而被拒）。
            ...listSkillRoots(),
            // spill 根：工具输出过大时 sidecar 落到这里，模型要读回全文。
            ...spillReadRoots(),
          ];
        },
        // 写：源文件夹、包声明的可写根、会话动态授权目录，以及各自的子目录。附件目录保持只读。
        // ensureWritableRoots 让这些名字先落成目录：Landlock/bwrap 在安装沙箱
        // 规则时要 open 它们，声明了却还没建过的目录会让子进程起不来。
        resolveAdditionalWriteRoots: async (chatId) => {
          const project = await localBackendRouter.resolveChatProject(chatId);
          return ensureWritableRoots([
            ...(project?.sourceFolders ?? []),
            ...collectPackExecWritableRoots(chatId),
            ...listChatGrantedDirectories(chatId),
            ensureCodeScratchDir(),
          ]);
        },
        approvalHandler: approvalBridge.handler,
        askUserHandler: askUserBridge.handler,
        // P2b: resume 时 sidecar 把记录里的读证据推给 LocalExecutor 的
        // readFileState（CC seed_read_state）——进程重启后自动 CAS 仍成立。
        readStateSeedHandler: (params) => {
          const state = (params as { state?: unknown } | undefined)?.state;
          const seeded = localExecutor.seedReadState(
            state && typeof state === 'object' && !Array.isArray(state)
              ? (state as Record<string, unknown>)
              : {},
          );
          return Promise.resolve({ seeded });
        },
        onLogLine: onLog,
      });
      // 后台刷新已启用 MCP 服务的工具列表（连接慢的 server 不阻塞启动）。
      void mcpServerRegistry.refreshAllEnabled();
      await schedulerService.start();
      // 预热共享可见 PTY：首条 agent 命令不必付 shell 启动成本。
      // 短命进程在这两秒内退出时必须取消，否则定时器会在关停之后再拉起一个 shell。
      warmTimer = setTimeout(() => {
        try {
          terminalManager.ensurePrimary();
        } catch (err) {
          onLog(`[terminal] pre-warm failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }, 2_000);
      // Phase 29: delayed non-blocking background ETag sync for model catalog.
      catalogSyncTimer = setTimeout(() => {
        void localBackendRouter.triggerBackgroundCatalogSync().catch((err) => {
          onLog(`[model-catalog] background sync error: ${err instanceof Error ? err.message : String(err)}`);
        });
      }, 5_000);
    },

    async shutdown(): Promise<void> {
      unsubscribeChatActivity();
      if (warmTimer) {
        clearTimeout(warmTimer);
        warmTimer = null;
      }
      if (catalogSyncTimer) {
        clearTimeout(catalogSyncTimer);
        catalogSyncTimer = null;
      }
      loopMonitor.dispose();
      await schedulerService.stop();
      terminalManager.killAll();
      await lspManager.dispose();
      // 包装配逆序关停（后装配的先停）。
      for (const handle of [...packHandles.values()].reverse()) {
        await handle.dispose?.();
      }
      await mcpExecutor.shutdownAll();
      await shutdownHostSidecar();
      instanceLease?.release();
      instanceLease = null;
      bindStorageInstance(null);
      await closeStorage();
    },
  };
}

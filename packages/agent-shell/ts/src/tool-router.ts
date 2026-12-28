import os from 'node:os';
import path from 'node:path';
import {
  LocalExecutor,
  buildProjectRootViolation,
  canonicalFencePath,
  expandFencePath,
  resolveFencePath,
  isPathWithinRoot,
  writableFenceRoots,
  writableFenceViolation,
  type LocalExecRequest,
  type LocalExecResult,
} from './local-executor.js';
import { writeShellStdin } from './shell-session.js';
import { LocalScriptRegistry } from './local-script-registry.js';
import { mcpExecutor, type McpServerConfig } from './mcp-executor.js';
import type { McpServerRegistry } from './mcp-server-registry.js';
import type { ProjectRegistry } from './project-registry.js';
import type { HookRunner } from './hooks/runner.js';
import type { TaskService } from './local-backend/task-service.js';
import type { WorktreeService } from './local-backend/worktree-service.js';
import type {
  OriginChannel,
  PackCredentialClient,
  Principal,
  ToolApprovalSpec,
  ToolContribution,
  ToolMode,
  ToolExposure,
} from './scenario/pack.js';
import { LOCAL_DEFAULT_PRINCIPAL } from './auth/index.js';
import {
  RejectedBeforeEffectError,
  validateArgsAgainstJsonSchema,
} from './sidecar/rejected-before-effect.js';

export type { ToolMode, ToolExposure } from './scenario/pack.js';
import {
  rankTools,
  resolveMaxResults,
  TOOL_SEARCH_DEFAULT_MAX_RESULTS,
} from './tool-search-rank.js';
import { maybeAutoInstallWrittenSkill } from './local-backend/skill-install.js';
import {
  filterToolsByPolicy,
  isToolAllowed,
  type AgentToolPolicy,
} from './local-backend/agent-capability.js';
import { processViewImage } from './image-attachment.js';
import { getSidecarSupervisor } from './llm/index.js';
import {
  PRESENT_FILES_SCHEMA,
  PRESENT_FILES_TOOL_NAME,
  executePresentFiles,
} from './present-files.js';
import {
  EMBED_TEXT_TOOL_NAME,
  EMBED_TEXT_TOOL_SCHEMA,
  GENERATE_IMAGE_TOOL_NAME,
  GENERATE_IMAGE_TOOL_SCHEMA,
  INSPECT_VISUAL_TOOL_NAME,
  INSPECT_VISUAL_TOOL_SCHEMA,
  SYNTHESIZE_SPEECH_TOOL_NAME,
  SYNTHESIZE_SPEECH_TOOL_SCHEMA,
  TRANSCRIBE_AUDIO_TOOL_NAME,
  TRANSCRIBE_AUDIO_TOOL_SCHEMA,
} from './capabilities/index.js';
import {
  executeLspTool,
  isLspToolName,
  LSP_TOOL_SCHEMAS,
  type LspManager,
} from './lsp/index.js';
import {
  UI_SURFACE_RENDER_SCHEMA,
  UI_SURFACE_RENDER_TOOL_NAME,
  renderAndPersistUiSurface,
} from './local-backend/ui-surface.js';
import {
  MEMORY_PATCH_TOOL_NAME,
  MEMORY_PROPOSE_TOOL_NAME,
  MEMORY_READ_TOOL_NAME,
  MEMORY_REMOVE_TOOL_NAME,
  MEMORY_SEARCH_TOOL_NAME,
  MEMORY_TOOL_SCHEMAS,
  executeMemoryTool,
} from './memory/tools.js';
import type { ScopedStore } from './storage/scoped-store.js';
import { isHostToolCapabilityEnabled } from './host-tools.js';
import { getResolvedHostTools } from './host-tools-runtime.js';
import { GoalStore, MODEL_GOAL_ACTIONS } from './goal-store.js';
import type { LoopPtyMonitor } from './local-backend/loop-pty-monitor.js';
import { searchGlob, searchGrep } from './workspace-search.js';

/** 已注册 MCP 服务的动态工具名前缀：`mcp__<serverKey>__<toolName>`。 */
export const MCP_DYNAMIC_TOOL_PREFIX = 'mcp__';

/**
 * 工具曝光分层（Steerable Wave 2 同构）：`direct` 进模型可见列表；
 * `deferred` 可分发、可经 `tool_search` 发现，但不占每轮工具列表的 token；
 * `hidden` 仅可分发。缺省 `direct`。
 *
 * ToolMode / ToolExposure 的单一真源在 scenario/pack.ts（pack-sdk），
 * 本模块 re-export 兼容既有调用方。
 */

/** deferred 层的发现缝：一个 direct 层搜索工具，关键词命中即调。 */
export const TOOL_SEARCH_TOOL_NAME = 'tool_search';

export interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/**
 * 单次工具执行的调用上下文（按 chat 解析，随每次 execute 传入）。
 *
 * `projectRoot` 是项目模式的硬沙箱根：非空时
 *   - 读路径必须落在根内，或落在 additionalReadRoots 内（含各自子目录）
 *   - 写路径必须落在根内，或落在 additionalWriteRoots 内（含各自子目录）
 *   - local_exec_shell 的 cwd 默认改为项目根；显式 cwd 可以落在可写根外，
 *     命令仍启动。命令沙箱开着时，写入由 exec 沙箱拒绝；沙箱关掉时这次写入不会被沙箱拦住。
 *     pwsh 与 local_run_snippet 的 cwd 仍必须落在可写根内
 * 无项目对话（null/缺省）行为与之前完全一致。
 */
export interface ToolExecContext {
  projectRoot?: string | null;
  /**
   * 额外只读根（会话附件目录、源文件夹）。只放宽 local_read_file。
   * 每个根包含其全部子目录。
   */
  additionalReadRoots?: string[] | null;
  /**
   * 额外可写根（项目源文件夹）。放宽写入、编辑和命令 cwd。
   * 每个根包含其全部子目录。附件目录不在这里。
   */
  additionalWriteRoots?: string[] | null;
  /**
   * 4.6a：调用发生的 chat。task_run / task_status / task_result 需要它把
   * 任务绑定到来源对话（任务表按 chatId 归组）；reverse-tools 从
   * toolContext.chatId 透传。缺省（CLI/直接 exec 场景）时任务工具拒绝服务。
   */
  chatId?: string;
  /** Optional cancellation signal for long-running host tools (e.g. generate_image). */
  signal?: AbortSignal;
  /**
   * 本轮智能体的工具准入策略（「智能体管理」页配置，router 按本轮生效的
   * 智能体解析后随 toolContext 下发）。分发层按它复检：被拒的工具即使模型
   * 从历史里捞到名字直接调用也会被拒绝——与 plan 模式同款的双层执行
   * （广告层不出 + 分发层拒绝）。缺省 = 不限制。
   */
  toolPolicy?: AgentToolPolicy | null;
  /** Authoritative authenticated principal injected by the host router. */
  principal?: Principal;
  /** Originating entry channel for channel-specific safety gates. */
  originChannel?: OriginChannel;
  /** Host-managed credential broker client scoped to `principal`. */
  credentials?: PackCredentialClient;
  /** Optional scoped store override for multi-tenant request contexts. */
  store?: ScopedStore;
  /** True when executing inside a delegated subagent. */
  isSubagent?: boolean;
  /** True when executing inside a forked conversation. */
  isFork?: boolean;
  /** Canonical workspace memory scopeId (`project.folderPath` when bound, `'default'` otherwise). */
  memoryWorkspaceId?: string;
}

export interface ToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  mode: ToolMode;
  /** 曝光层；缺省 `direct`。MCP 动态工具默认 `deferred`。 */
  exposure?: ToolExposure;
  /** 审批分组。缺省时 sidecar 用工具名做类别。 */
  approval?: ToolApprovalSpec;
  /** 非幂等写工具标记（false = 执行中异常落入 outcome_unknown）。 */
  idempotent?: boolean;
  /** 签批等级（'outward' = 强制逐次人类确认）。 */
  checkpoint?: 'standard' | 'outward';
}

/** 审批类别：小写开头，最长 64，且不占用内置类别。 */
export const APPROVAL_CATEGORY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

export const RESERVED_APPROVAL_CATEGORIES: ReadonlySet<string> = new Set([
  'network_egress',
  'sandbox_escalation',
]);

/**
 * 装配期校验包工具的审批类别。非法或与内置类别同名时抛错，宿主不装上该包。
 */
export function assertToolApproval(contribution: Pick<ToolContribution, 'name' | 'approval'>): void {
  const approval = contribution.approval;
  if (approval == null) return;
  const category = approval.category;
  if (
    typeof category !== 'string'
    || !APPROVAL_CATEGORY_PATTERN.test(category)
    || RESERVED_APPROVAL_CATEGORIES.has(category)
  ) {
    throw new Error(
      `[tool-router] tool ${contribution.name} has invalid approval category '${String(category)}'`,
    );
  }
}

type ShellExecutor = (request: LocalExecRequest) => Promise<LocalExecResult>;

/**
 * web_search / web_fetch 的执行缝（W5-2）：唯一实现在 sidecar 的
 * `web_tools.py`（SSRF 策略、字节上限、重定向上限都在那里），宿主只持
 * schema 并经前向 `tool.invoke` 前转——与 local_* 工具"两处实现、契约
 * 对齐"的模式相反，网络读取对刻意单实现，因此不进 tool-contract。
 * main.ts 在 sidecar 启动后用 `tool.list` 握手填充可用集。
 */
export type WebToolDelegate = (
  name: 'web_search' | 'web_fetch',
  args: Record<string, unknown>,
) => Promise<unknown>;

/** 前转 RPC 超时：sidecar 侧单次请求上限默认 30s（可配到 600s），这里给足余量。 */
export const WEB_TOOL_RPC_TIMEOUT_MS = 130_000;

/**
 * 插件生命周期 RPC 缝：sidecar 的 `plugin.*` 方法（list/enable/disable/reload）
 * 由 PluginRegistry 背书。宿主只持 schema 并经此 delegate 直调——与 web 工具
 * 不同，这些是普通 RPC 而非 tool.invoke（不经过模型工具分发层）。
 */
export type PluginRpcDelegate = (
  method:
    | 'plugin.list'
    | 'plugin.enable'
    | 'plugin.disable'
    | 'plugin.reload'
    | 'plugin.tools.describe',
  params?: Record<string, unknown>,
) => Promise<unknown>;

/**
 * 插件自带工具的执行缝：唯一实现在 sidecar 的插件路由上，宿主只持
 * `plugin.tools.describe` 给出的 schema，调用经 `tool.invoke` 前转（与 web
 * 工具同一模式）。审批已在 sidecar CoreLoop 的 ApprovalExecutor 完成。
 */
export type PluginToolDelegate = (
  name: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

/** sidecar `plugin.tools.describe` 的单条描述（见 docs/spec/plugin-host.md）。 */
interface PluginToolDescriptor {
  name: string;
  description?: string;
  schema?: Record<string, unknown>;
  mode?: string;
  plugin?: string | null;
}

const PLUGIN_TOOL_MODES: ReadonlySet<string> = new Set(['read', 'safe_write', 'destructive']);

/**
 * 本机是否提供网络读取工具（`STEERABLE_WEB_TOOLS=0` 关闭）。
 *
 * 同一个开关同时管住两件事：`tool.list` 握手是否把 web 工具装进本路由，
 * 以及 layer-1 Seatbelt profile 是否放行它们所需的出网（解析器 + 80/443）。
 * 两者必须同源——只放宽不暴露是白开的口子，只暴露不放宽则每次抓取都死在
 * 名字解析上，而模型会把它解释成用户断网。
 */
export function webToolsEnabled(): boolean {
  return process.env.STEERABLE_WEB_TOOLS !== '0';
}

export class ToolRouter {
  constructor(
    private readonly localExecutor: LocalExecutor,
    private readonly localScriptRegistry: LocalScriptRegistry,
    private readonly shellExecutor?: ShellExecutor,
    /** 可选：已注册的外部 MCP 服务（设置界面导入）。有缓存工具的服务会追加为一等工具。 */
    readonly mcpRegistry?: McpServerRegistry,
    /** 可选：项目注册表（项目模式）。路由层用它把 chat.projectId 解析成沙箱根目录。 */
    readonly projectRegistry?: ProjectRegistry
  ) {}

  /**
   * 场景包贡献的工具（0.3a 开槽）。schema 进 listSchemas，分发在 execute
   * 的 default 分支——内置工具优先，名字冲突在注册时响亮失败。
   */
  private readonly contributedTools = new Map<string, ToolContribution>();

  /**
   * 注册一组场景工具贡献。与既有工具（内置 / 任务 / web / MCP / 插件 /
   * 已注册贡献）重名即抛错——一个包装不上却静默丢工具是能力暗损。
   */
  registerToolContributions(contributions: readonly ToolContribution[]): void {
    const existing = new Set(this.listSchemas().map((s) => s.name));
    for (const contribution of contributions) {
      if (existing.has(contribution.name)) {
        throw new Error(`[tool-router] duplicate tool name from contribution: ${contribution.name}`);
      }
      assertToolApproval(contribution);
      this.contributedTools.set(contribution.name, contribution);
      existing.add(contribution.name);
    }
  }

  /**
   * sidecar 握手得到的网络读取工具可用集。web_search 只在 sidecar 配好
   * 搜索后端（设置页免费 DuckDuckGo / Tavily 钥 / STEERABLE_WEB_SEARCH_API_KEY /
   * TAVILY_API_KEY，或 STEERABLE_WEB_SEARCH_PROVIDER=host）时注册——
   * 宿主不猜，避免出现"工具在列表里但一调就报未配置"。
   */
  private webToolDelegate: WebToolDelegate | null = null;
  private webToolNames = new Set<string>();
  /**
   * OpenAI hosted search executed in this process with the chat credential.
   * Set when the sidecar registered `web_search` via provider=host so the
   * host must not forward the call back into the sidecar.
   */
  private hostedWebSearch: ((args: Record<string, unknown>) => Promise<unknown>) | null = null;

  /**
   * 4.6a/4.6b：跨 turn 任务与 git worktree 服务。setter 注入（与
   * setWebTools 同模式）——main.ts 里 ToolRouter 先于 TaskService 构造
   * （TaskService 反向依赖 ToolRouter 的工具列表），构造后再接线。
   * 未接线时任务/worktree 工具不出场（schema 都不出，模型看不到）。
   */
  private taskService: TaskService | null = null;
  private worktreeService: WorktreeService | null = null;
  private loopMonitor: Pick<LoopPtyMonitor, 'start' | 'list' | 'stop'> | null = null;
  private imageGenHost: {
    isConfigured: () => boolean;
    execute: (
      args: Record<string, unknown>,
      ctx: { projectRoot: string | null; chatId?: string; signal?: AbortSignal },
    ) => Promise<unknown>;
  } | null = null;
  private visionHost: {
    isConfigured: () => boolean;
    execute: (
      args: Record<string, unknown>,
      ctx: {
        projectRoot: string | null;
        additionalReadRoots?: readonly string[] | null;
        signal?: AbortSignal;
      },
    ) => Promise<unknown>;
  } | null = null;
  private embeddingHost: {
    isConfigured: () => boolean;
    execute: (
      args: Record<string, unknown>,
      ctx: { signal?: AbortSignal },
    ) => Promise<unknown>;
  } | null = null;
  private asrHost: {
    isConfigured: () => boolean;
    execute: (
      args: Record<string, unknown>,
      ctx: {
        projectRoot: string | null;
        additionalReadRoots?: readonly string[] | null;
        signal?: AbortSignal;
      },
    ) => Promise<unknown>;
  } | null = null;
  private ttsHost: {
    isConfigured: () => boolean;
    execute: (
      args: Record<string, unknown>,
      ctx: { projectRoot: string | null; chatId?: string; signal?: AbortSignal },
    ) => Promise<unknown>;
  } | null = null;
  private lspManager: LspManager | null = null;

  setImageGenHost(
    host: {
      isConfigured: () => boolean;
      execute: (
        args: Record<string, unknown>,
        ctx: { projectRoot: string | null; chatId?: string; signal?: AbortSignal },
      ) => Promise<unknown>;
    } | null,
  ): void {
    this.imageGenHost = host;
  }

  setVisionHost(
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
  ): void {
    this.visionHost = host;
  }

  setEmbeddingHost(
    host: {
      isConfigured: () => boolean;
      execute: (
        args: Record<string, unknown>,
        ctx: { signal?: AbortSignal },
      ) => Promise<unknown>;
    } | null,
  ): void {
    this.embeddingHost = host;
  }

  setAsrHost(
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
  ): void {
    this.asrHost = host;
  }

  setTtsHost(
    host: {
      isConfigured: () => boolean;
      execute: (
        args: Record<string, unknown>,
        ctx: { projectRoot: string | null; chatId?: string; signal?: AbortSignal },
      ) => Promise<unknown>;
    } | null,
  ): void {
    this.ttsHost = host;
  }

  setLspManager(manager: LspManager | null): void {
    this.lspManager = manager;
  }

  getLspManager(): LspManager | null {
    return this.lspManager;
  }

  setTaskServices(services: { taskService: TaskService; worktreeService: WorktreeService } | null): void {
    this.taskService = services?.taskService ?? null;
    this.worktreeService = services?.worktreeService ?? null;
  }

  getWorktreeService(): WorktreeService | null {
    return this.worktreeService;
  }

  setLoopMonitor(monitor: Pick<LoopPtyMonitor, 'start' | 'list' | 'stop'> | null): void {
    this.loopMonitor = monitor;
  }

  listMonitoredLoops(chatId: string) {
    return this.loopMonitor?.list(chatId) ?? [];
  }

  stopMonitoredLoop(chatId: string, loopId: string): boolean {
    if (!this.loopMonitor?.list(chatId).some((loop) => loop.id === loopId)) return false;
    return this.loopMonitor.stop(loopId);
  }

  /** 会话目标的持久化。缺省写到用户数据目录；测试注入临时文件。 */
  private goalStore: GoalStore | null = null;
  private phase9Store: ScopedStore | null = null;
  private hookRunnerRef: HookRunner | null = null;

  setHookRunner(runner: HookRunner | null): void {
    this.hookRunnerRef = runner;
  }

  get hookRunner(): HookRunner | null {
    return this.hookRunnerRef;
  }

  setGoalStore(store: GoalStore | null): void {
    this.goalStore = store;
  }

  setPhase9Store(store: ScopedStore | null): void {
    this.phase9Store = store;
  }

  /** 目标工具使用的存储；LocalBackendRouter 的续跑与目标路由共用同一实例。 */
  goals(): GoalStore {
    if (!this.goalStore) this.goalStore = GoalStore.default();
    return this.goalStore;
  }

  setWebTools(delegate: WebToolDelegate | null, names: readonly string[] = []): void {
    this.webToolDelegate = delegate;
    this.webToolNames = new Set(names);
  }

  setHostedWebSearch(
    handler: ((args: Record<string, unknown>) => Promise<unknown>) | null,
  ): void {
    this.hostedWebSearch = handler;
  }

  /**
   * sidecar 握手后注入插件 RPC 缝。未注入（sidecar 缺席/握手失败）时
   * plugin_* 工具一个 schema 都不出——模型看不到不可用的工具。
   */
  private pluginRpc: PluginRpcDelegate | null = null;
  private pluginToolInvoke: PluginToolDelegate | null = null;
  /** 已启用插件的工具（名字 → schema），由 refreshPluginTools 从 sidecar 同步。 */
  private pluginToolSchemas = new Map<string, ToolSchema>();

  setPluginRpc(
    delegate: PluginRpcDelegate | null,
    invokeTool: PluginToolDelegate | null = null,
  ): void {
    this.pluginRpc = delegate;
    this.pluginToolInvoke = delegate ? invokeTool : null;
    if (!delegate) this.pluginToolSchemas = new Map();
  }

  private pluginToolsEnabled(): boolean {
    return getResolvedHostTools().plugins.capability;
  }

  /**
   * 从 sidecar 拉取已启用插件的工具描述，替换宿主侧的插件工具集。
   * 启动握手后和每次 plugin_enable / plugin_disable / plugin_reload 成功后
   * 调用，保证模型看到的集合与 sidecar 路由上可分发的集合一致。
   * 与内置 / 场景包工具重名的插件工具被跳过并告警——内置工具优先。
   */
  async refreshPluginTools(): Promise<void> {
    if (!this.pluginRpc || !this.pluginToolInvoke) {
      this.pluginToolSchemas = new Map();
      return;
    }
    const result = (await this.pluginRpc('plugin.tools.describe')) as {
      tools?: PluginToolDescriptor[];
    } | null;
    this.pluginToolSchemas = new Map();
    const taken = new Set(this.listSchemas().map((s) => s.name));
    const next = new Map<string, ToolSchema>();
    for (const tool of result?.tools ?? []) {
      if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
      if (taken.has(tool.name)) {
        console.warn(
          `[tool-router] plugin tool ${tool.name} (${tool.plugin ?? 'unknown plugin'}) shadows a host tool; skipped`,
        );
        continue;
      }
      const owner = tool.plugin ? `[plugin:${tool.plugin}] ` : '';
      next.set(tool.name, {
        name: tool.name,
        description: `${owner}${tool.description || tool.name}`,
        inputSchema:
          tool.schema && typeof tool.schema === 'object'
            ? tool.schema
            : { type: 'object', properties: {} },
        mode: (tool.mode && PLUGIN_TOOL_MODES.has(tool.mode) ? tool.mode : 'external') as ToolMode,
        exposure: 'deferred',
      });
    }
    this.pluginToolSchemas = next;
  }

  listSchemas(): ToolSchema[] {
    return [
      {
        name: 'local_exec_shell',
        description:
          'Execute a shell command in a pseudo-terminal. Set pty to false for a plain pipe. ' +
          'Set yieldMs to return while the command is still running; the result includes sessionId. ' +
          'Continue that same session with write_stdin (write input, or pass empty chars to poll new output). ' +
          'When this host is configured with a remote endpoint, the command runs on that host instead of this machine.',
        mode: 'destructive',
        inputSchema: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            cwd: { type: 'string' },
            timeout: { type: 'number', description: 'Timeout in milliseconds (e.g. 30000). If a small number like 15 or 30 is provided, it is assumed to be in seconds and automatically multiplied by 1000.' },
            pty: { type: 'boolean', description: 'Run in a pseudo-terminal. Defaults to true.' },
            yieldMs: {
              type: 'number',
              description:
                'Return after this many milliseconds if the command is still running, and include sessionId for write_stdin. Omit to wait until exit or timeout.',
            },
          },
          required: ['command'],
        },
      },
      {
        name: 'write_stdin',
        description:
          'Write more input to a running local_exec_shell session, or poll its new output. ' +
          'Pass the sessionId from that command. chars is sent to the terminal; omit it or pass an empty string to only collect output that arrived since the last call. ' +
          'Does not start a new command and does not ask for approval again.',
        mode: 'local',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', description: 'sessionId returned by local_exec_shell.' },
            chars: { type: 'string', description: 'Input to write. Empty string polls new output only.' },
            yieldMs: {
              type: 'number',
              description: 'How long to wait for new output, in milliseconds. Defaults to 1000.',
            },
          },
          required: ['sessionId'],
        },
      },
      {
        name: 'local_read_file',
        description:
          'Read a local text file. Large files can be paged with offset/limit (1-based line numbers); ' +
          'a paged or clipped result is marked `partial: true`, and a full-file overwrite of a path ' +
          'only partially read in this session is rejected — use local_edit_file for targeted changes, ' +
          'or finish reading all segments before rewriting.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            offset: {
              type: 'number',
              description: 'Optional 1-based line number to start reading from (for paging large files).',
            },
            limit: {
              type: 'number',
              description: 'Optional maximum number of lines to return (for paging large files).',
            },
          },
          required: ['path'],
        },
      },
      {
        name: 'view_image',
        description:
          'Look at a local PNG, JPEG, or WebP image. The result includes an actual image content part the model can see, not merely a path or base64 text. ' +
          'Use region for a pixel or normalized 0–1 crop, maxEdge to bound the longest output edge, and jpeg to reduce payload size.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Local PNG, JPEG, or WebP path.' },
            region: {
              type: 'object',
              description:
                'Optional crop {x,y,w,h}; use either pixel values or all-normalized 0–1 values.',
              properties: {
                x: { type: 'number' },
                y: { type: 'number' },
                w: { type: 'number' },
                h: { type: 'number' },
              },
              required: ['x', 'y', 'w', 'h'],
              additionalProperties: false,
            },
            maxEdge: {
              type: 'integer',
              minimum: 1,
              maximum: 4096,
              description: 'Resize the longest output edge to at most this many pixels (default 1568).',
            },
            format: {
              type: 'string',
              enum: ['png', 'jpeg'],
              description: 'Output encoding. JPEG usually uses fewer bytes/tokens.',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
      {
        name: 'local_write_file',
        description: 'Write content to local file path',
        mode: 'destructive',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            content: { type: 'string' },
            createDirs: { type: 'boolean' },
            expectedVersion: {
              type: 'string',
              description:
                'Optional. The `version` returned by your last local_read_file of this path. When provided, the write is rejected if the file changed since — prevents overwriting external edits.',
            },
          },
          required: ['path', 'content'],
        },
      },
      {
        name: 'local_edit_file',
        description:
          'Make targeted edits to an existing local file WITHOUT rewriting the whole file. ' +
          'Provide one or more {oldText, newText} edits: each oldText is located in the current file ' +
          '(exact match, then whitespace-tolerant, then Unicode-punctuation-normalized) and replaced by newText. ' +
          'Prefer this over local_write_file for modifying existing files — it is safer (no full-file retype) and cheaper. ' +
          'All edits are matched against the original file, must not overlap, and apply together; if any oldText is not found or ambiguous the whole call fails and nothing is written. ' +
          'For safety, first local_read_file the path, then pass its `version` as expectedVersion so the edit is rejected if the file changed underneath you.',
        mode: 'destructive',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path to edit.' },
            edits: {
              type: 'array',
              description: 'One or more targeted replacements, applied together.',
              items: {
                type: 'object',
                properties: {
                  oldText: {
                    type: 'string',
                    description: 'Exact snippet to replace. Include enough surrounding lines to be unique.',
                  },
                  newText: { type: 'string', description: 'Replacement text.' },
                },
                required: ['oldText', 'newText'],
              },
            },
            expectedVersion: {
              type: 'string',
              description:
                'Optional. The `version` returned by your last local_read_file of this path. When provided, the edit is rejected on conflict.',
            },
          },
          required: ['path', 'edits'],
        },
      },
      PRESENT_FILES_SCHEMA,
      UI_SURFACE_RENDER_SCHEMA,
      ...MEMORY_TOOL_SCHEMAS,
      {
        name: 'local_open_path',
        description: 'Open local path or URL',
        mode: 'local',
        inputSchema: {
          type: 'object',
          properties: {
            target: { type: 'string' },
          },
          required: ['target'],
        },
      },
      {
        // R14 P1 同名物理清理：原名 local_run_code 与 sidecar 的 run_code 同名
        // 并列、模型难辨。更名为 local_run_snippet（跑独立代码片段 + 装依赖，
        // 主机侧、不可链工具），与 run_code（程序化工具调用、受限子进程、可链
        // 工具）职责清晰区分。direct 曝光保留，86-proactive-coding 技能条件不变。
        name: 'local_run_snippet',
        description:
          'Write a code snippet to a scratch file and run it with the local Python/Node interpreter, ' +
          'optionally installing dependencies first (pipPackages / npmPackages). ' +
          'Use this to proactively solve tasks no dedicated tool covers: data processing, format conversion, ' +
          'parsing, computation, batch file operations, automation glue. ' +
          'Returns stdout/stderr/exitCode plus scriptPath (snippet is kept on disk for inspection).',
        mode: 'destructive',
        inputSchema: {
          type: 'object',
          properties: {
            language: {
              type: 'string',
              enum: ['python', 'node'],
              description: 'Interpreter for the snippet.',
            },
            code: { type: 'string', description: 'Complete source code of the snippet.' },
            cwd: {
              type: 'string',
              description:
                'Working directory. Project-bound chats: defaults to the project root and must stay inside it.',
            },
            timeout: {
              type: 'number',
              description:
                'Run timeout in milliseconds (a small number like 30 is treated as seconds). Dependency installs get their own generous timeout.',
            },
            pipPackages: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Python deps to `pip install` before running (e.g. ["pandas", "openpyxl"]). Uses --user, with an automatic venv fallback on PEP 668 systems.',
            },
            npmPackages: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Node deps to `npm install` into the scratch dir before running (e.g. ["xlsx"]). Scripts can require/import them directly.',
            },
          },
          required: ['language', 'code'],
        },
      },
      {
        name: 'local_list_scripts',
        description: 'List all saved local scripts',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'local_run_script',
        description: 'Run a saved local script by scriptId',
        mode: 'local',
        inputSchema: {
          type: 'object',
          properties: {
            scriptId: { type: 'string' },
          },
          required: ['scriptId'],
        },
      },
      {
        name: 'mcp_list_tools',
        description:
          'List tools from one MCP server. Pass command for stdio or url for unauthenticated Streamable HTTP.',
        mode: 'external',
        inputSchema: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            url: { type: 'string' },
            args: { type: 'array', items: { type: 'string' } },
            cwd: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'mcp_tool_exec',
        description:
          'Execute one MCP tool. Pass command for stdio or url for unauthenticated Streamable HTTP.',
        mode: 'external',
        inputSchema: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            url: { type: 'string' },
            args: { type: 'array', items: { type: 'string' } },
            cwd: { type: 'string' },
            toolName: { type: 'string' },
            toolArgs: { type: 'object' },
          },
          required: ['toolName'],
          additionalProperties: false,
        },
      },
      {
        name: 'mcp_list_resources',
        description:
          'List read-only MCP resources from registered enabled MCP servers (optionally filtered by server name/key) or an explicit command/url.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            server: {
              type: 'string',
              description: 'Optional registered MCP server name or serverKey; omit to list across all enabled servers.',
            },
            command: { type: 'string' },
            url: { type: 'string' },
            args: { type: 'array', items: { type: 'string' } },
            cwd: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'mcp_read_resource',
        description:
          'Read an MCP resource by URI with automatic 128 KiB UTF-8 truncation and secret redaction. Pass server (registered name/serverKey) or command/url.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            server: {
              type: 'string',
              description: 'Registered MCP server name or serverKey.',
            },
            uri: {
              type: 'string',
              description: 'Exact resource URI returned by mcp_list_resources.',
            },
            maxBytes: {
              type: 'integer',
              description: 'Optional byte cap (max 131072).',
            },
            command: { type: 'string' },
            url: { type: 'string' },
            args: { type: 'array', items: { type: 'string' } },
            cwd: { type: 'string' },
          },
          required: ['uri'],
          additionalProperties: false,
        },
      },
      // deferred 层的发现缝（Wave 2 工具分层）：MCP 动态工具不占每轮
      // 列表，模型用这个工具按相关度找到它们，命中即调。
      {
        name: TOOL_SEARCH_TOOL_NAME,
        description:
          'Search for additional tools not in the initial tool list. Returns full tool schemas; a matched tool can be called immediately by name.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description:
                'Search terms ranked against deferred tool names and descriptions, best matches first.',
            },
            max_results: {
              type: 'integer',
              description: `Cap on returned schemas (default ${TOOL_SEARCH_DEFAULT_MAX_RESULTS}).`,
            },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
      ...this.listParityToolSchemas(),
      ...this.listLoopToolSchemas(),
      // ─── 4.6a/4.6b 跨 turn 后台任务 + git worktree 隔离 ─────────────
      // 服务未接线（CLI/test）时一个 schema 都不出——模型看不到不可用的工具。
      ...this.listTaskAndWorktreeSchemas(),
      ...this.listImageGenToolSchemas(),
      ...this.listVisionToolSchemas(),
      ...this.listEmbeddingToolSchemas(),
      ...this.listAsrToolSchemas(),
      ...this.listTtsToolSchemas(),
      ...this.listLspToolSchemas(),
      ...this.listWebToolSchemas(),
      ...this.listRegisteredMcpToolSchemas(),
      ...this.listPluginToolSchemas(),
      // 插件自带的工具：与 MCP 动态工具同在 deferred 层，经 tool_search 发现。
      // 名字不带族前缀，按名归族会漏过 plugins 能力开关，这里显式判定。
      ...(this.pluginToolsEnabled() ? this.pluginToolSchemas.values() : []),
      // ─── 场景包贡献的工具（0.3a 开槽） ─────────────────
      ...[...this.contributedTools.values()].map((c) => {
        const effectiveIdempotent = c.idempotent ?? (c.mode === 'read' ? undefined : false);
        return {
          name: c.name,
          description: c.description,
          inputSchema: c.inputSchema,
          mode: c.mode,
          ...(c.exposure ? { exposure: c.exposure } : {}),
          ...(c.approval ? { approval: c.approval } : {}),
          ...(effectiveIdempotent !== undefined ? { idempotent: effectiveIdempotent } : {}),
          ...(c.checkpoint ? { checkpoint: c.checkpoint } : {}),
        };
      }),
    ];
  }

  /**
   * 插件生命周期工具（框架 plugin.* RPC 的模型面）。全在 deferred 层：
   * 插件管理是低频运维动作，不值每轮工具列表的 token——模型经
   * tool_search 发现，命中即调。写操作（enable/disable/reload）标
   * destructive，走宿主审批链。
   */
  private listImageGenToolSchemas(): ToolSchema[] {
    if (!this.imageGenHost?.isConfigured()) return [];
    return [GENERATE_IMAGE_TOOL_SCHEMA];
  }

  private listVisionToolSchemas(): ToolSchema[] {
    if (!this.visionHost?.isConfigured()) return [];
    return [INSPECT_VISUAL_TOOL_SCHEMA];
  }

  private listEmbeddingToolSchemas(): ToolSchema[] {
    if (!this.embeddingHost?.isConfigured()) return [];
    return [EMBED_TEXT_TOOL_SCHEMA];
  }

  private listAsrToolSchemas(): ToolSchema[] {
    if (!this.asrHost?.isConfigured()) return [];
    return [TRANSCRIBE_AUDIO_TOOL_SCHEMA];
  }

  private listTtsToolSchemas(): ToolSchema[] {
    if (!this.ttsHost?.isConfigured()) return [];
    return [SYNTHESIZE_SPEECH_TOOL_SCHEMA];
  }

  private listLspToolSchemas(): ToolSchema[] {
    if (!this.lspManager || !this.lspManager.hasAnyServerAvailable()) return [];
    return [...LSP_TOOL_SCHEMAS];
  }

  private listPluginToolSchemas(): ToolSchema[] {
    if (!this.pluginRpc) return [];
    const nameParam = {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The plugin name from plugin_list.' },
      },
      required: ['name'],
      additionalProperties: false,
    } as const;
    return [
      {
        name: 'plugin_list',
        description:
          'List every tool plugin the agent runtime has loaded, with lifecycle state (enabled, reloadable) and the tools each provides.',
        mode: 'read',
        exposure: 'deferred',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
      {
        name: 'plugin_enable',
        description:
          'Enable a disabled plugin so its tools become dispatchable again. Use plugin_list first for the exact name.',
        mode: 'destructive',
        exposure: 'deferred',
        inputSchema: nameParam,
      },
      {
        name: 'plugin_disable',
        description:
          'Disable a plugin without unloading its code; its tools leave the dispatch surface until re-enabled. Use plugin_list first for the exact name.',
        mode: 'destructive',
        exposure: 'deferred',
        inputSchema: nameParam,
      },
      {
        name: 'plugin_reload',
        description:
          'Hot-reload a reloadable plugin from its source, picking up code changes without a restart. Use plugin_list first for the exact name.',
        mode: 'destructive',
        exposure: 'deferred',
        inputSchema: nameParam,
      },
    ];
  }

  /**
   * 内容搜索、PowerShell、会话目标。后台任务的 job_* 跟 task 服务一起出场。
   */
  private listParityToolSchemas(): ToolSchema[] {
    return [
      {
        name: 'grep',
        description:
          'Search file contents under the project (or an optional subdirectory). '
          + 'pattern is a JavaScript regular expression. Optional glob limits which relative paths are scanned. '
          + 'Skips dependency and VCS directories. Returns {path, line, text} hits. Prefer this over shell rg/grep.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'JavaScript regular expression matched per line.' },
            path: { type: 'string', description: 'Directory to search. Defaults to the project root.' },
            glob: { type: 'string', description: 'Optional fnmatch, e.g. "*.ts" or "src/**/*.py".' },
          },
          required: ['pattern'],
          additionalProperties: false,
        },
      },
      {
        name: 'glob',
        description:
          'List project files whose relative path matches a glob. A pattern without "/" matches any directory. '
          + 'Prefer this over shell find or ls.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Glob, e.g. "*.ts" or "src/**/*.py".' },
            path: { type: 'string', description: 'Directory to search. Defaults to the project root.' },
          },
          required: ['pattern'],
          additionalProperties: false,
        },
      },
      {
        name: 'pwsh',
        description:
          'Run a PowerShell command. On Windows this is powershell.exe; elsewhere it runs pwsh '
          + '(PowerShell 7) and fails clearly when that binary is not installed. '
          + 'Use local_exec_shell for the platform default shell.',
        mode: 'destructive',
        inputSchema: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            cwd: { type: 'string' },
            timeout: {
              type: 'number',
              description: 'Timeout in milliseconds. A small number like 30 is treated as seconds.',
            },
          },
          required: ['command'],
          additionalProperties: false,
        },
      },
      {
        name: 'get_goal',
        description:
          'Read this chat\'s persisted goal, including the id and revision that update_goal requires. '
          + 'goal is null when none exists.',
        mode: 'read',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
      {
        name: 'create_goal',
        description:
          'Create a persisted goal for this chat. Only when the user explicitly asks to track a goal; never infer one from an ordinary task. '
          + 'While the goal is active the host keeps starting follow-up turns until you mark it complete or blocked. '
          + 'Fails if an unfinished goal already exists.',
        mode: 'safe_write',
        inputSchema: {
          type: 'object',
          properties: {
            objective: { type: 'string', description: 'What done looks like, as a result rather than an activity.' },
          },
          required: ['objective'],
          additionalProperties: false,
        },
      },
      {
        name: 'update_goal',
        description:
          'Change the current goal\'s status. Pass the id and revision from get_goal; a stale revision is rejected, re-read and retry. '
          + 'complete: only after checking every requirement of the objective against current evidence (files, command output, test results) and no required work remains. '
          + 'blocked (needs reason): only after the same blocker has recurred for at least three consecutive goal turns and no safe next action exists; never because the work is hard or slow. '
          + 'pause: only when the user explicitly asks. Resuming and editing the objective are user-only.',
        mode: 'safe_write',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            revision: { type: 'integer' },
            action: { type: 'string', enum: [...MODEL_GOAL_ACTIONS] },
            reason: { type: 'string', description: 'Required for action=blocked.' },
          },
          required: ['id', 'revision', 'action'],
          additionalProperties: false,
        },
      },
    ];
  }

  /**
   * 4.6a/4.6b 任务与 worktree 工具的 schema。task_run 立即返回
   * （任务在后台独立流里跨 turn 跑完）；worktree_* 操作绑定项目的
   * git 仓库。description 用英文（面向模型），与 local_* 工具同款。
   */
  private listTaskAndWorktreeSchemas(): ToolSchema[] {
    if (!this.taskService || !this.worktreeService) return [];
    return [
      {
        name: 'task_run',
        description:
          'Run a self-contained task in the background as an independent agent run that keeps going after this turn ends. '
          + 'Returns immediately with {taskId, status:"running"}; check progress with task_status and collect the final answer with task_result. '
          + 'No project binding is required — omit worktree for a plain background run. '
          + 'worktree:true is OPTIONAL isolation for code changes: it needs the chat bound to a git project and runs the task '
          + 'in a fresh worktree (its own branch) that the user can merge or discard from the task panel. '
          + 'If a worktree run fails on project binding, retry WITHOUT worktree instead of refusing the task. '
          + 'Orchestration: dependsOn (taskIds of THIS chat) makes the task wait (status:"blocked") until every dependency completes, '
          + 'then it starts automatically — build pipelines like "run tests after the fix task". A failed dependency fails the task fast.',
        mode: 'local',
        inputSchema: {
          type: 'object',
          properties: {
            task: {
              type: 'string',
              description:
                'Complete, self-contained instructions — the background run sees none of this conversation.',
            },
            worktree: {
              type: 'boolean',
              description:
                'Run inside a fresh isolated git worktree (requires the chat to be bound to a project that is a git repo).',
            },
            worktreeName: {
              type: 'string',
              description: 'Optional worktree/branch name slug (default: auto).',
            },
            dependsOn: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Optional taskIds (from earlier task_run results in this chat) that must all complete before this task starts.',
            },
          },
          required: ['task'],
          additionalProperties: false,
        },
      },
      {
        name: 'task_send',
        description:
          'Send a message into a RUNNING background task — the task receives it mid-run as steering (agent-to-agent messaging). '
          + 'Use it to narrow scope, add findings, or redirect a running task. Fails with needsFollowup while the task is blocked or still starting; '
          + 'a finished task cannot receive messages — run a new task instead.',
        mode: 'local',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: { type: 'string' },
            message: {
              type: 'string',
              description: 'The steering message the running task receives.',
            },
          },
          required: ['taskId', 'message'],
          additionalProperties: false,
        },
      },
      {
        name: 'task_status',
        description:
          'Check background task status. With taskId returns that task; without it lists this chat\'s tasks (running first by recency).',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'task_result',
        description:
          'Collect the final answer of a finished background task. Fails with needsFollowup while the task is still running — poll later instead of re-running the task.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: { type: 'string' },
          },
          required: ['taskId'],
          additionalProperties: false,
        },
      },
      {
        name: 'worktree_create',
        description:
          'Create an isolated git worktree of the bound project (directory <project>/.steerable/worktrees/<name> on a new steerable/<name> branch). '
          + 'Returns its path. Idempotent on the name — an existing worktree is returned as-is.',
        mode: 'safe_write',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Worktree name slug (default: auto).' },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'worktree_list',
        description: 'List the bound project\'s managed worktrees (name, path, branch).',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: 'worktree_status',
        description:
          'Inspect a managed git worktree\'s uncommitted files, ahead commit count, changed file list, and diff stat relative to the main checkout HEAD before merging.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Worktree name or path.' },
          },
          required: ['name'],
          additionalProperties: false,
        },
      },
      {
        name: 'worktree_merge',
        description:
          'Commit any uncommitted changes inside a managed git worktree and merge its `steerable/<name>` branch back into the main checkout (`--no-ff`), then clean up the worktree. '
          + 'Pass dryRun:true to run a non-destructive 3-way conflict preflight without modifying the main checkout or deleting the worktree. '
          + 'If a merge conflict occurs, the main checkout is rolled back cleanly (`merge --abort`) and the worktree is preserved.',
        mode: 'destructive',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Worktree name or path to merge.' },
            commitMessage: {
              type: 'string',
              description: 'Optional commit message for uncommitted changes inside the worktree.',
            },
            dryRun: {
              type: 'boolean',
              description: 'When true, run a 3-way merge conflict preflight without touching the main checkout.',
            },
          },
          required: ['name'],
          additionalProperties: false,
        },
      },
      {
        name: 'job_list',
        description:
          'List this chat\'s background jobs (the same records task_run creates). '
          + 'Each row includes job_id (the taskId), status, and the task text.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: 'job_output',
        description:
          'Read the final answer of a background job. job_id is the taskId from task_run or job_list. '
          + 'Fails with needsFollowup while the job is still running.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            job_id: { type: 'string', description: 'taskId of the background job.' },
          },
          required: ['job_id'],
          additionalProperties: false,
        },
      },
      {
        name: 'job_kill',
        description:
          'Stop a running or blocked background job. A finished job cannot be killed. '
          + 'job_id is the taskId from task_run or job_list.',
        mode: 'destructive',
        inputSchema: {
          type: 'object',
          properties: {
            job_id: { type: 'string', description: 'taskId of the background job.' },
            reason: { type: 'string', description: 'Optional note stored on the job.' },
          },
          required: ['job_id'],
          additionalProperties: false,
        },
      },
      {
        name: 'worktree_remove',
        description:
          'Remove a managed worktree and delete its branch — the DISCARD path, any unmerged changes are lost. '
          + 'To keep the changes, ask the user to merge from the task panel instead.',
        mode: 'destructive',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Worktree name or path.' },
          },
          required: ['name'],
          additionalProperties: false,
        },
      },
    ];
  }

  private listLoopToolSchemas(): ToolSchema[] {
    if (!this.loopMonitor) return [];
    return [
      {
        name: 'loop_create',
        description:
          'Start recurring local work for this chat after running it once in the current turn. '
          + 'Each interval wakes this chat until the loop is stopped or the host exits.',
        mode: 'safe_write',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: {
              type: 'string',
              description:
                'Self-contained work to run on every wake. Include the terminal condition for finite monitoring; '
                + 'omit a terminal condition for open-ended recurring work.',
            },
            intervalSeconds: {
              type: 'integer',
              description: 'Positive fixed interval in seconds.',
            },
          },
          required: ['prompt', 'intervalSeconds'],
          additionalProperties: false,
        },
      },
      {
        name: 'loop_list',
        description: 'List recurring local loops owned by this chat.',
        mode: 'read',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
      {
        name: 'loop_stop',
        description: 'Stop one recurring local loop owned by this chat.',
        mode: 'safe_write',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
      },
    ];
  }

  /**
   * 网络读取对（W5-2）：schema 与 sidecar `web_tools.py` 保持一致；description
   * 用英文（面向模型），与 local_* 工具同款。可用集由握手决定，未握手/未注册
   * 时一个 schema 都不出——模型看不到不可用的工具。
   */
  private listWebToolSchemas(): ToolSchema[] {
    if (!this.webToolDelegate) return [];
    const schemas: ToolSchema[] = [];
    if (this.webToolNames.has('web_fetch')) {
      schemas.push({
        name: 'web_fetch',
        description:
          'Fetch one public web page over http(s) and return its text (HTML is converted to plain text). '
          + 'Private/loopback/link-local targets are refused; cross-origin redirects are reported, not followed — re-issue the call with the reported URL.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'The http(s) URL to fetch.' },
          },
          required: ['url'],
          additionalProperties: false,
        },
      });
    }
    if (this.webToolNames.has('web_search')) {
      schemas.push({
        name: 'web_search',
        description:
          'Search the public web. Returns titled results with URLs and snippets; follow up with web_fetch on a result URL to read the page.',
        mode: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'The search query.' },
            max_results: {
              type: 'integer',
              description: 'Cap on returned results (default 8, ceiling 20).',
            },
          },
          required: ['query'],
          additionalProperties: false,
        },
      });
    }
    return schemas;
  }

  /**
   * 已注册 MCP 服务的动态工具。服务的工具列表来自注册表的内存缓存
   * （启动后台刷新 + 设置界面"测试连接"刷新），没缓存或已禁用的服务不出场。
   * 全部落在 deferred 层：MCP 目录是最大的无界第三方工具来源，不为每个
   * schema 每轮付 token——模型经 `tool_search` 发现，命中即调。
   */
  private listRegisteredMcpToolSchemas(): ToolSchema[] {
    if (!this.mcpRegistry) return [];
    const out: ToolSchema[] = [];
    for (const server of this.mcpRegistry.list()) {
      if (!server.enabled) continue;
      const cached = this.mcpRegistry.getCachedTools(server.id);
      if (!cached || cached.tools.length === 0) continue;
      const key = this.mcpRegistry.serverKey(server);
      for (const tool of cached.tools) {
        out.push({
          name: `${MCP_DYNAMIC_TOOL_PREFIX}${key}__${tool.name}`,
          description: `[MCP:${server.name}] ${tool.description || tool.name}`,
          inputSchema:
            tool.inputSchema && typeof tool.inputSchema === 'object'
              ? (tool.inputSchema as Record<string, unknown>)
              : { type: 'object', properties: {} },
          mode: 'external',
          exposure: 'deferred',
        });
      }
    }
    return out;
  }

  /**
   * 模型可见列表：仅 direct 层。`tool_search` 只有在存在 deferred 层时
   * 才占一个列表槽——没有可发现的东西时它是每轮请求里的死重。
   * 分发不按层设卡：被发现的 deferred 工具按名直调（execute 不查层）。
   *
   * @param policy 本轮智能体的工具准入策略；被拒的工具连 schema 都不出。
   *   deferred 层同样按策略过滤，所以策略拒掉全部 deferred 工具时
   *   `tool_search` 也一并退场（没有可发现的东西）。缺省 = 不限制。
   */
  listModelSchemas(policy?: AgentToolPolicy | null): ToolSchema[] {
    const effective = policy ?? { mode: 'all', tools: [] };
    const tools = getResolvedHostTools();
    const all = filterToolsByPolicy(this.listSchemas(), effective).filter((s) =>
      isHostToolCapabilityEnabled(s.name, tools),
    );
    const hasDeferred = all.some(s => s.exposure === 'deferred');
    return all.filter(s => {
      if ((s.exposure ?? 'direct') !== 'direct') return false;
      if (s.name === TOOL_SEARCH_TOOL_NAME && !hasDeferred) return false;
      return true;
    });
  }

  getSchemaByName(toolName: string): ToolSchema | null {
    return this.listSchemas().find(schema => schema.name === toolName) || null;
  }

  async execute(call: ToolCall, context?: ToolExecContext): Promise<unknown> {
    const args = call.arguments || {};
    const projectRoot = context?.projectRoot ?? null;
    // 智能体工具策略的分发层复检：广告层（listModelSchemas / tool_search）
    // 已经把被拒的工具藏了，但模型可能从历史或幻觉里捞出名字直调。
    const toolPolicy = context?.toolPolicy ?? null;
    if (toolPolicy && !isToolAllowed(toolPolicy, call.name)) {
      throw RejectedBeforeEffectError.create(
        'policy_denied',
        `工具 ${call.name} 被当前智能体的工具策略拒绝（智能体管理 → 工具权限）`,
        false,
      );
    }
    if (!isHostToolCapabilityEnabled(call.name, getResolvedHostTools())) {
      throw RejectedBeforeEffectError.create(
        'capability_disabled',
        `工具 ${call.name} 未在本产品引入`,
        false,
      );
    }
    if (call.name.startsWith(MCP_DYNAMIC_TOOL_PREFIX)) {
      return await this.executeRegisteredMcpTool(call.name, args);
    }
    if (isLspToolName(call.name)) {
      if (!this.lspManager) {
        return {
          success: false,
          code: 'LSP_UNAVAILABLE',
          error: 'Host LSP manager is not configured in this environment.',
        };
      }
      return await executeLspTool(call.name, args, this.lspManager, {
        projectRoot,
        additionalReadRoots: context?.additionalReadRoots ?? null,
      });
    }
    switch (call.name) {
      case TOOL_SEARCH_TOOL_NAME:
        return this.executeToolSearch(args, toolPolicy);
      case 'web_fetch':
      case 'web_search':
        return await this.executeWebTool(call.name, args);
      case 'local_exec_shell':
        return await this.executeShell(
          {
            command: String(args.command || ''),
            cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
            timeout: typeof args.timeout === 'number' ? args.timeout : undefined,
            pty: args.pty !== false,
            yieldMs: typeof args.yieldMs === 'number' ? args.yieldMs : undefined,
          },
          projectRoot,
          context?.additionalWriteRoots ?? null,
          { allowOutside: true },
        );
      case 'write_stdin':
        return await writeShellStdin({
          sessionId: typeof args.sessionId === 'string' ? args.sessionId : '',
          chars: typeof args.chars === 'string' ? args.chars : '',
          yieldMs: typeof args.yieldMs === 'number' ? args.yieldMs : 1000,
        });
      case 'local_read_file':
        return await this.localExecutor.readLocalFile(
          {
            path: String(args.path || ''),
          },
          projectRoot,
          context?.additionalReadRoots ?? null,
        );
      case 'view_image': {
        if (args.format !== undefined && args.format !== 'png' && args.format !== 'jpeg') {
          return {
            success: false,
            error: 'format 必须是 png 或 jpeg',
            needsFollowup: true,
          };
        }
        const sourcePath = this.resolveReadablePath(
          String(args.path || ''),
          projectRoot,
          context?.additionalReadRoots ?? null,
        );
        if ('error' in sourcePath) {
          return { success: false, error: sourcePath.error, needsFollowup: true };
        }
        const region =
          args.region && typeof args.region === 'object'
            ? {
                x: Number((args.region as Record<string, unknown>).x),
                y: Number((args.region as Record<string, unknown>).y),
                w: Number((args.region as Record<string, unknown>).w),
                h: Number((args.region as Record<string, unknown>).h),
              }
            : undefined;
        return processViewImage({
          path: sourcePath.path,
          region,
          maxEdge: typeof args.maxEdge === 'number' ? args.maxEdge : undefined,
          format: args.format === 'png' || args.format === 'jpeg' ? args.format : undefined,
        });
      }
      case 'local_write_file': {
        const written = await this.localExecutor.writeLocalFile(
          {
            path: String(args.path || ''),
            content: String(args.content || ''),
            createDirs: Boolean(args.createDirs),
            expectedVersion:
              typeof args.expectedVersion === 'string' ? args.expectedVersion : undefined,
          },
          projectRoot,
          context?.additionalWriteRoots ?? null,
        );
        this.autoInstallSkillOnSuccess(written, args.path);
        return await this.attachPostWriteDiagnostics(written, args, projectRoot, context);
      }
      case 'local_edit_file': {
        const edits = Array.isArray(args.edits)
          ? args.edits
              .filter(e => e && typeof e === 'object')
              .map(e => ({
                oldText: String((e as Record<string, unknown>).oldText ?? ''),
                newText: String((e as Record<string, unknown>).newText ?? ''),
              }))
          : [];
        const edited = await this.localExecutor.editLocalFile(
          {
            path: String(args.path || ''),
            edits,
            expectedVersion:
              typeof args.expectedVersion === 'string' ? args.expectedVersion : undefined,
          },
          projectRoot,
          context?.additionalWriteRoots ?? null,
        );
        this.autoInstallSkillOnSuccess(edited, args.path);
        return await this.attachPostWriteDiagnostics(edited, args, projectRoot, context);
      }
      case PRESENT_FILES_TOOL_NAME:
        return await executePresentFiles(args, projectRoot, {
          store: context?.store ?? this.phase9Store ?? undefined,
          chatId: context?.chatId,
          principal: context?.principal,
        });
      case GENERATE_IMAGE_TOOL_NAME:
        if (!this.imageGenHost) {
          return {
            success: false,
            code: 'CAPABILITY_NOT_CONFIGURED',
            capability: 'image_gen',
            error:
              'Image generation model is not configured. Open Settings -> Model services -> Image generation to configure one.',
          };
        }
        return await this.imageGenHost.execute(args, {
          projectRoot,
          chatId: context?.chatId,
          signal: context?.signal,
        });
      case INSPECT_VISUAL_TOOL_NAME:
        if (!this.visionHost) {
          return {
            success: false,
            code: 'CAPABILITY_NOT_CONFIGURED',
            capability: 'vision',
            error:
              'Visual inspection capability is not configured. Enable the vision capability slot in Settings -> Model services.',
          };
        }
        return await this.visionHost.execute(args, {
          projectRoot,
          additionalReadRoots: context?.additionalReadRoots ?? null,
          signal: context?.signal,
        });
      case EMBED_TEXT_TOOL_NAME:
        if (!this.embeddingHost) {
          return {
            success: false,
            code: 'CAPABILITY_NOT_CONFIGURED',
            capability: 'embedding',
            error:
              'Embedding capability is not configured. Enable the embedding capability slot in Settings -> Model services.',
          };
        }
        return await this.embeddingHost.execute(args, {
          signal: context?.signal,
        });
      case TRANSCRIBE_AUDIO_TOOL_NAME:
        if (!this.asrHost) {
          return {
            success: false,
            code: 'CAPABILITY_NOT_CONFIGURED',
            capability: 'asr',
            error:
              'Speech recognition (ASR) capability is not configured. Enable the asr capability slot in Settings -> Model services.',
          };
        }
        return await this.asrHost.execute(args, {
          projectRoot,
          additionalReadRoots: context?.additionalReadRoots ?? null,
          signal: context?.signal,
        });
      case SYNTHESIZE_SPEECH_TOOL_NAME:
        if (!this.ttsHost) {
          return {
            success: false,
            code: 'CAPABILITY_NOT_CONFIGURED',
            capability: 'tts',
            error:
              'Speech synthesis (TTS) capability is not configured. Enable the tts capability slot in Settings -> Model services.',
          };
        }
        return await this.ttsHost.execute(args, {
          projectRoot,
          chatId: context?.chatId,
          signal: context?.signal,
        });
      case UI_SURFACE_RENDER_TOOL_NAME: {
        const activeStore = context?.store ?? this.phase9Store;
        if (!activeStore || !context?.chatId) {
          return {
            success: false,
            error: 'ui_surface_render requires an active chat context.',
          };
        }
        const surface = await renderAndPersistUiSurface({
          store: activeStore,
          chatId: context.chatId,
          principal: context.principal,
          raw: args,
        });
        return {
          success: true,
          surface,
        };
      }
      case MEMORY_SEARCH_TOOL_NAME:
      case MEMORY_READ_TOOL_NAME:
      case MEMORY_PROPOSE_TOOL_NAME:
      case MEMORY_PATCH_TOOL_NAME:
      case MEMORY_REMOVE_TOOL_NAME: {
        const activeStore = context?.store ?? this.phase9Store;
        if (!activeStore) {
          return { success: false, error: 'memory tools require an active store.', effect: 'none' };
        }
        return await executeMemoryTool(call.name, args, {
          store: activeStore,
          chatId: context?.chatId,
          workspaceId: context?.memoryWorkspaceId ?? (projectRoot ?? undefined),
          principal: context?.principal,
          isSubagent: context?.isSubagent,
          isFork: context?.isFork,
        });
      }
      case 'local_open_path':
        return await this.localExecutor.openLocalTarget({
          target: String(args.target || ''),
        });
      case 'local_run_snippet': {
        // cwd 默认项目根；执行阶段如果当前回合开启了 OS 命令沙箱，通过 sandbox.wrap 包入同一沙箱边界。
        const sandboxed = this.applyProjectCwdSandbox(
          { cwd: typeof args.cwd === 'string' ? args.cwd : undefined },
          projectRoot,
          context?.additionalWriteRoots ?? null,
        );
        if ('error' in sandboxed) return sandboxed.error;
        const chatId = context?.chatId;
        const supervisor = chatId ? getSidecarSupervisor() : null;
        return await this.localExecutor.runCode({
          language: String(args.language || ''),
          code: String(args.code || ''),
          cwd: sandboxed.request.cwd,
          timeout: typeof args.timeout === 'number' ? args.timeout : undefined,
          pipPackages: Array.isArray(args.pipPackages)
            ? args.pipPackages.map(String)
            : undefined,
          npmPackages: Array.isArray(args.npmPackages)
            ? args.npmPackages.map(String)
            : undefined,
          ...(supervisor && chatId
            ? {
                sandboxWrap: (cmd: string) =>
                  supervisor.call('sandbox.wrap', { chatId, command: cmd }),
              }
            : {}),
        });
      }
      case 'local_list_scripts':
        return { success: true, scripts: this.localScriptRegistry.list() };
      case 'local_run_script': {
        const scriptId = String(args.scriptId || '');
        const script = this.localScriptRegistry.getById(scriptId);
        if (!script) {
          return { success: false, error: `Script not found: ${scriptId}` };
        }
        return await this.localExecutor.executeShell({
          command: script.command,
          cwd: script.cwd,
          timeout: script.timeout,
        });
      }
      case 'mcp_list_tools': {
        const cfg = this.resolveMcpConfig(args);
        return await mcpExecutor.listTools(cfg);
      }
      case 'mcp_tool_exec': {
        const cfg = this.resolveMcpConfig(args);
        const toolName = String(args.toolName || '');
        const toolArgs = (args.toolArgs || {}) as Record<string, unknown>;
        return await mcpExecutor.executeTool(cfg, toolName, toolArgs);
      }
      case 'mcp_list_resources': {
        if (typeof args.command === 'string' || typeof args.url === 'string') {
          const cfg = this.resolveMcpConfig(args);
          return await mcpExecutor.listResources(cfg);
        }
        if (!this.mcpRegistry) {
          return { success: true, resources: [] };
        }
        const targetServer = typeof args.server === 'string' ? args.server.trim() : '';
        if (targetServer) {
          const srv = this.mcpRegistry.findEnabledServer(targetServer);
          if (!srv) {
            return {
              success: false,
              error: `MCP server "${targetServer}" not found or disabled`,
            };
          }
          const refreshed = await this.mcpRegistry.refreshResources(srv.id);
          if (refreshed.error) {
            return { success: false, error: refreshed.error };
          }
          const srvKey = this.mcpRegistry.serverKey(srv);
          return {
            success: true,
            resources: refreshed.resources.map((r) => ({
              ...r,
              server: srvKey,
              serverName: srv.name,
            })),
          };
        }
        await Promise.allSettled(
          this.mcpRegistry
            .list()
            .filter((s) => s.enabled && !this.mcpRegistry!.getCachedResources(s.id))
            .map((s) => this.mcpRegistry!.refreshResources(s.id)),
        );
        return {
          success: true,
          resources: this.mcpRegistry.listEnabledResourceEntries(),
        };
      }
      case 'mcp_read_resource': {
        const uri = typeof args.uri === 'string' ? args.uri.trim() : '';
        if (!uri) {
          return { success: false, error: 'uri is required', needsFollowup: true };
        }
        const maxBytes =
          typeof args.maxBytes === 'number' && Number.isFinite(args.maxBytes)
            ? args.maxBytes
            : undefined;
        if (typeof args.command === 'string' || typeof args.url === 'string') {
          const cfg = this.resolveMcpConfig(args);
          return await mcpExecutor.readResource(cfg, uri, { maxBytes });
        }
        if (!this.mcpRegistry) {
          return { success: false, error: 'MCP server registry unavailable' };
        }
        let targetServer = typeof args.server === 'string' ? args.server.trim() : '';
        if (!targetServer) {
          const matched = this.mcpRegistry
            .listEnabledResourceEntries()
            .find((r) => r.uri === uri);
          if (matched) targetServer = matched.serverKey;
        }
        if (!targetServer) {
          return {
            success: false,
            error: 'server is required when reading an uncached MCP resource URI',
            needsFollowup: true,
          };
        }
        return await this.mcpRegistry.readEnabledResource(targetServer, uri, { maxBytes });
      }
      case 'plugin_list':
      case 'plugin_enable':
      case 'plugin_disable':
      case 'plugin_reload': {
        if (!this.pluginRpc) {
          throw new Error('plugin tools unavailable: sidecar plugin registry not wired');
        }
        const method = call.name.replace('_', '.') as
          | 'plugin.list'
          | 'plugin.enable'
          | 'plugin.disable'
          | 'plugin.reload';
        const params = call.name === 'plugin_list' ? undefined : { name: String(args.name || '') };
        const result = await this.pluginRpc(method, params);
        if (call.name !== 'plugin_list') await this.refreshPluginTools();
        return result;
      }

      case 'grep':
      case 'glob': {
        const requested = typeof args.path === 'string' ? args.path.trim() : '';
        const start = requested
          ? this.resolveReadablePath(requested, projectRoot, context?.additionalReadRoots ?? null)
          : { path: projectRoot ? expandFencePath(projectRoot) : process.cwd() };
        if ('error' in start) {
          return { success: false, error: start.error, needsFollowup: true };
        }
        if (call.name === 'grep') {
          return searchGrep({
            root: start.path,
            pattern: String(args.pattern || ''),
            glob: typeof args.glob === 'string' ? args.glob : undefined,
          });
        }
        return searchGlob({ root: start.path, pattern: String(args.pattern || '') });
      }
      case 'pwsh': {
        const script = String(args.command || '');
        if (!script.trim()) {
          return { success: false, error: 'command is required', needsFollowup: true };
        }
        const sandboxWrapped = args._sandboxWrapped === true;
        const command = sandboxWrapped
          ? script
          : process.platform === 'win32'
            ? script
            : `pwsh -NoProfile -NonInteractive -Command ${JSON.stringify(script)}`;
        return await this.executeShell(
          {
            command,
            cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
            timeout: typeof args.timeout === 'number' ? args.timeout : undefined,
            shell: !sandboxWrapped && process.platform === 'win32' ? 'powershell' : undefined,
          },
          projectRoot,
          context?.additionalWriteRoots ?? null,
        );
      }
      case 'get_goal':
      case 'create_goal':
      case 'update_goal':
        return this.executeGoalTool(call.name, args, context);
      case 'loop_create':
      case 'loop_list':
      case 'loop_stop':
        return this.executeLoopTool(call.name, args, context);
      case 'job_list':
      case 'job_output':
      case 'job_kill':
        return this.executeJobTool(call.name, args, context);

      case 'task_run': {
        const chatId = this.requireTaskContext(context);
        const dependsOn = Array.isArray(args.dependsOn)
          ? args.dependsOn.filter((x): x is string => typeof x === 'string' && x.length > 0)
          : undefined;
        const result = await this.taskService!.runTask({
          chatId,
          task: String(args.task || ''),
          worktree: args.worktree === true,
          worktreeName: typeof args.worktreeName === 'string' ? args.worktreeName : undefined,
          dependsOn,
        });
        return {
          success: true,
          ...result,
          hint: result.status === 'blocked'
            ? '任务已登记为 blocked：依赖任务全部完成后会自动点火，不需要你轮询催促。'
            : '任务已在后台独立运行（不随本轮对话结束而停止）。用 task_status 查进度、task_result 取最终结果；不要在本轮等待它。',
        };
      }
      case 'task_send': {
        const chatId = this.requireTaskContext(context);
        return this.taskService!.sendMessage(
          chatId,
          String(args.taskId || ''),
          String(args.message || ''),
        );
      }
      case 'task_status': {
        const chatId = this.requireTaskContext(context);
        return this.taskService!.status(
          chatId,
          typeof args.taskId === 'string' && args.taskId ? args.taskId : undefined,
        );
      }
      case 'task_result': {
        const chatId = this.requireTaskContext(context);
        return this.taskService!.result(chatId, String(args.taskId || ''));
      }
      case 'worktree_create': {
        const chatId = this.requireTaskContext(context);
        const wt = await this.worktreeService!.createWorktree(
          chatId,
          typeof args.name === 'string' && args.name ? args.name : undefined,
        );
        return { success: true, ...wt };
      }
      case 'worktree_list': {
        const chatId = this.requireTaskContext(context);
        const worktrees = await this.worktreeService!.listWorktrees(chatId);
        return { success: true, total: worktrees.length, worktrees };
      }
      case 'worktree_status': {
        const chatId = this.requireTaskContext(context);
        const status = await this.worktreeService!.inspectWorktree(
          chatId,
          String(args.name || ''),
        );
        return { success: true, ...status };
      }
      case 'worktree_merge': {
        const chatId = this.requireTaskContext(context);
        const result = await this.worktreeService!.mergeWorktree(
          chatId,
          String(args.name || ''),
          typeof args.commitMessage === 'string' ? args.commitMessage : undefined,
          { dryRun: args.dryRun === true },
        );
        return { success: true, ...result };
      }
      case 'worktree_remove': {
        const chatId = this.requireTaskContext(context);
        const result = await this.worktreeService!.removeWorktree(
          chatId,
          String(args.name || ''),
        );
        return { success: true, ...result };
      }

      default: {
        // 场景包贡献的工具在 default 分发：内置工具优先（注册时已拒重名）。
        const contributed = this.contributedTools.get(call.name);
        if (contributed) {
          validateArgsAgainstJsonSchema(call.name, contributed.inputSchema, args);
          const safePrincipal = Object.freeze({
            ...(context?.principal ?? LOCAL_DEFAULT_PRINCIPAL),
          });
          return await contributed.handler(args, {
            projectRoot: context?.projectRoot,
            chatId: context?.chatId,
            principal: safePrincipal,
            originChannel: context?.originChannel ?? 'web',
            ...(context?.credentials ? { credentials: context.credentials } : {}),
          });
        }
        if (this.pluginToolSchemas.has(call.name) && this.pluginToolInvoke) {
          if (!this.pluginToolsEnabled()) {
            throw new Error(`工具 ${call.name} 未在本产品引入`);
          }
          return await this.pluginToolInvoke(call.name, args);
        }
        return { success: false, error: `Unknown tool: ${call.name}` };
      }
    }
  }

  /**
   * 任务/worktree 工具的调用上下文：必须有来源 chatId（任务表按 chat 归组、
   * 项目围栏按 chat 解析）。schema 出场 ⇒ 服务已接线，这里只缺 chatId 时
   * 抛错（reverse-tools 总是透传；缺了就是接线 bug，响亮失败）。
   */
  private async executeGoalTool(
    name: string,
    args: Record<string, unknown>,
    context?: ToolExecContext,
  ): Promise<unknown> {
    const chatId = context?.chatId;
    if (!chatId) {
      return { success: false, error: '目标工具需要 chatId 调用上下文', needsFollowup: true };
    }
    const store = this.goals();
    if (name === 'get_goal') return store.get(chatId);
    if (name === 'create_goal') return store.create(chatId, String(args.objective || ''));
    return store.update({
      chatId,
      id: String(args.id || ''),
      revision: typeof args.revision === 'number' ? args.revision : Number.NaN,
      action: String(args.action || ''),
      actor: 'model',
      reason: typeof args.reason === 'string' ? args.reason : undefined,
    });
  }

  private executeLoopTool(
    name: string,
    args: Record<string, unknown>,
    context?: ToolExecContext,
  ): unknown {
    const chatId = this.requireChatContext(context, 'loop tools');
    if (!this.loopMonitor) {
      return { success: false, error: 'loop monitor unavailable', needsFollowup: true };
    }
    if (name === 'loop_list') {
      return { success: true, loops: this.loopMonitor.list(chatId) };
    }
    if (name === 'loop_stop') {
      const id = String(args.id || '');
      const owned = this.loopMonitor.list(chatId).some((loop) => loop.id === id);
      if (!owned) return { success: false, error: 'loop not found', needsFollowup: true };
      return { success: this.loopMonitor.stop(id) };
    }
    try {
      const loop = this.loopMonitor.start({
        chatId,
        prompt: String(args.prompt || ''),
        intervalSeconds:
          typeof args.intervalSeconds === 'number' ? args.intervalSeconds : Number.NaN,
        cwd: context?.projectRoot ?? undefined,
      });
      return { success: true, loop };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        needsFollowup: true,
      };
    }
  }

  private async executeJobTool(
    name: string,
    args: Record<string, unknown>,
    context?: ToolExecContext,
  ): Promise<unknown> {
    const chatId = this.requireTaskContext(context);
    const jobId = String(args.job_id || '');
    if (name === 'job_list') {
      const listed = await this.taskService!.status(chatId);
      const tasks = Array.isArray(listed.tasks) ? listed.tasks : [];
      return {
        ...listed,
        jobs: tasks.map((task) => {
          const row = task as { taskId?: string };
          return { ...row, job_id: row.taskId };
        }),
      };
    }
    if (!jobId) return { success: false, error: 'job_id 不能为空', needsFollowup: true };
    if (name === 'job_output') return this.taskService!.result(chatId, jobId);
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;
    return this.taskService!.kill(chatId, jobId, reason);
  }

  private requireTaskContext(context?: ToolExecContext): string {
    if (!this.taskService || !this.worktreeService) {
      throw new Error('任务/worktree 服务未接线（main.ts setTaskServices）');
    }
    const chatId = context?.chatId;
    if (!chatId) {
      throw new Error('任务/worktree 工具需要 chatId 调用上下文');
    }
    return chatId;
  }

  private requireChatContext(context: ToolExecContext | undefined, owner: string): string {
    const chatId = context?.chatId;
    if (!chatId) throw new Error(`${owner} 需要 chatId 调用上下文`);
    return chatId;
  }

  /**
   * Agent 写出 `…/skills/<name>/SKILL.md` 且该目录还不在已知 skill root 上时，
   * 拷进用户技能目录，Skill 设置 / `/` 菜单不必再手动导入。
   */
  private autoInstallSkillOnSuccess(result: unknown, writtenPath: unknown): void {
    if (!result || typeof result !== 'object' || (result as { success?: boolean }).success !== true) {
      return;
    }
    if (typeof writtenPath !== 'string' || !writtenPath) return;
    try {
      maybeAutoInstallWrittenSkill(writtenPath);
    } catch (err) {
      console.warn('[skill-install] auto-install failed', err);
    }
  }

  private async attachPostWriteDiagnostics<T extends { success: boolean }>(
    result: T,
    args: Record<string, unknown>,
    projectRoot: string | null,
    context?: ToolExecContext,
  ): Promise<T> {
    if (!result.success || !this.lspManager || args.includeDiagnostics === false) {
      return result;
    }
    const rawPath = typeof args.path === 'string' ? args.path : '';
    if (!rawPath) return result;
    const summary = await this.lspManager.collectPostWriteDiagnostics({
      filePath: rawPath,
      projectRoot,
      additionalReadRoots: context?.additionalReadRoots ?? null,
    });
    if (!summary) return result;
    return {
      ...result,
      lspDiagnostics: summary,
    };
  }

  /**
   * 项目模式的 cwd 解析：有可写根时，缺省 cwd 收到项目家目录。
   * 相对 cwd 按家目录解析（而不是进程 cwd）。`~` 与命令围栏同一规则。
   *
   * `allowOutside` 为真时，落在可写根外的 cwd 仍原样交给执行器。只有
   * `local_exec_shell` 走这条路。命令沙箱开着时，审批卡说明写入该目录会被拒绝；
   * 沙箱关掉时卡片不说这句话，这次写入也不会被沙箱拦住。
   * `pwsh` 与代码片段不走这条路，越界 cwd 继续返回路径越界。
   *
   * 命令文本里内嵌的绝对路径无法可靠解析。文件读写工具另有路径围栏，
   * 不随命令沙箱开关放行。命令沙箱开着时，shell 的实际写盘还受 exec 沙箱的
   * writableRoots 约束，那些根含其子目录。
   */
  private applyProjectCwdSandbox<T extends { cwd?: string }>(
    request: T,
    projectRoot?: string | null,
    additionalWriteRoots?: string[] | null,
    options?: { allowOutside?: boolean },
  ): { request: T } | { error: LocalExecResult } {
    const roots = writableFenceRoots(projectRoot, additionalWriteRoots);
    if (roots.length === 0) return { request };
    const home = projectRoot ? expandFencePath(projectRoot) : roots[0];
    if (request.cwd) {
      const expanded = request.cwd.startsWith('~')
        ? path.join(os.homedir(), request.cwd.slice(1))
        : request.cwd;
      const resolvedCwd = canonicalFencePath(path.isAbsolute(expanded)
        ? path.resolve(expanded)
        : path.resolve(home, expanded));
      const violation = writableFenceViolation(resolvedCwd, roots);
      if (violation && !options?.allowOutside) {
        return {
          error: {
            success: false,
            error: violation,
            platform: process.platform,
          },
        };
      }
      return { request: { ...request, cwd: resolvedCwd } };
    }
    return { request: { ...request, cwd: home } };
  }

  private async executeShell(
    request: LocalExecRequest,
    projectRoot?: string | null,
    additionalWriteRoots?: string[] | null,
    options?: { allowOutside?: boolean },
  ): Promise<LocalExecResult> {
    const sandboxed = this.applyProjectCwdSandbox(
      request,
      projectRoot,
      additionalWriteRoots,
      options,
    );
    if ('error' in sandboxed) return sandboxed.error;
    if (this.shellExecutor) {
      return this.shellExecutor(sandboxed.request);
    }
    return this.localExecutor.executeShell(sandboxed.request);
  }

  private resolveReadablePath(
    inputPath: string,
    projectRoot?: string | null,
    additionalReadRoots?: string[] | null,
  ): { path: string } | { error: string } {
    if (!inputPath.trim()) return { error: 'path 不能为空' };
    const resolved = resolveFencePath(inputPath, projectRoot);
    if (!projectRoot) return { path: resolved };
    const root = expandFencePath(projectRoot);
    const inAdditionalRoot = (additionalReadRoots ?? []).some((candidate) =>
      isPathWithinRoot(resolved, expandFencePath(candidate)));
    if (!isPathWithinRoot(resolved, root) && !inAdditionalRoot) {
      return { error: buildProjectRootViolation(resolved, root) };
    }
    return { path: resolved };
  }

  private resolveMcpConfig(args: Record<string, unknown>): McpServerConfig {
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    const url = typeof args.url === 'string' ? args.url.trim() : '';
    if (command && url) throw new Error('MCP 调用只能提供 command 或 url 之一');
    if (url) return { transport: 'streamable-http', url };
    if (!command) throw new Error('MCP 调用需要 command（stdio）或 url（Streamable HTTP）');
    return {
      transport: 'stdio',
      command,
      args: Array.isArray(args.args) ? args.args.map(item => String(item)) : undefined,
      cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
    };
  }

  /**
   * `tool_search` 处理器：BM25 排序 deferred 名录（name 分词计两次），返回
   * 完整 schema，结果有界（默认 8，封顶 20）。算法、常量、默认上限与返回
   * 文案都与 Steerable `tool_search.py` 对齐——同名工具在两侧给
   * 出同样的名次；hidden 层不进搜索。
   *
   * 智能体工具策略在这里同样生效：否则每轮列表藏起来的工具会从这条发现缝
   * 漏回去，「限制」只剩一半。
   */
  private executeToolSearch(
    args: Record<string, unknown>,
    policy: AgentToolPolicy | null,
  ): unknown {
    const cap = resolveMaxResults(args.max_results);
    const tools = getResolvedHostTools();
    const deferred = filterToolsByPolicy(
      this.listSchemas().filter(s => s.exposure === 'deferred'),
      policy ?? { mode: 'all', tools: [] },
    ).filter((s) => isHostToolCapabilityEnabled(s.name, tools));
    const ranked = rankTools(deferred, String(args.query ?? ''));
    const matches = ranked.slice(0, cap).map(schema => ({
      name: schema.name,
      description: schema.description,
      parameters: schema.inputSchema,
    }));
    return {
      matches,
      deferredCount: deferred.length,
      note: matches.length
        ? 'Matched tools are registered; call them by name with the returned schema.'
        : 'No deferred tools matched; try different search terms.',
    };
  }

  /**
   * 前转网络读取调用到 sidecar（W5-2）。走到这里说明 schema 已出场，
   * 即握手时 sidecar 注册了该工具；delegate 缺失/集合漂移是编程错误或
   * sidecar 中途重启，按响亮失败处理（reverse-tools 会把抛错包成
   * ToolResult）。
   */
  private async executeWebTool(
    name: 'web_fetch' | 'web_search',
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!this.webToolDelegate || !this.webToolNames.has(name)) {
      throw new Error(
        `工具 ${name} 当前不可用：sidecar 未注册该工具` +
          (name === 'web_search'
            ? '（web_search 需要在设置页选择免费搜索或填写 Tavily 钥，或配置 STEERABLE_WEB_SEARCH_API_KEY / TAVILY_API_KEY；OpenAI 可用聊天凭证走托管搜索）'
            : '') +
          '。',
      );
    }
    if (name === 'web_search' && this.hostedWebSearch) {
      return await this.hostedWebSearch(args);
    }
    return await this.webToolDelegate(name, args);
  }

  /** 执行注册表里的 MCP 动态工具（`mcp__<serverKey>__<toolName>`）。 */
  private async executeRegisteredMcpTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!this.mcpRegistry) {
      return { success: false, error: 'MCP 服务注册表不可用' };
    }
    const rest = name.slice(MCP_DYNAMIC_TOOL_PREFIX.length);
    const sep = rest.indexOf('__');
    if (sep === -1) {
      return { success: false, error: `无法解析的 MCP 工具名: ${name}` };
    }
    const serverKey = rest.slice(0, sep);
    const toolName = rest.slice(sep + 2);
    const server = this.mcpRegistry
      .list()
      .find((s) => s.enabled && this.mcpRegistry!.serverKey(s) === serverKey);
    if (!server) {
      return {
        success: false,
        error: `MCP 服务「${serverKey}」不存在或已禁用。请在 设置 → MCP 服务 中检查配置。`,
      };
    }
    return await mcpExecutor.executeTool(
      this.mcpRegistry.toExecutorConfig(server),
      toolName,
      args,
    );
  }
}

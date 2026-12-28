/**
 * sidecar 启动装配（W2/W4/W5 各反向通道 + egress 加固），Electron 主进程
 * （main.ts）与 BS server（server/index.ts）共用一份，避免两条宿主路径
 * 的启动行为漂移。
 *
 * 模块级持有 supervisor / egress proxy 引用，配对的 `shutdownHostSidecar`
 * 由宿主的退出钩子调用（Electron before-quit / BS SIGTERM）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../log.js';
import {
  SidecarSupervisor,
  type SidecarBootFailure,
} from './supervisor.js';
import { setSidecarSupervisor, setSidecarSupervisorPending, llmService } from '../llm/index.js';
import type { ScopedStore } from '../storage/scoped-store.js';
import { resolveSidecarStoragePath } from './storage-path.js';
import { getUserDataDir } from '../runtime.js';
import {
  resolveModelCatalogCachePath,
  resolveModelCatalogOverridesPath,
} from '../local-backend/model-catalog-sync.js';
import {
  deriveEgressAllowListFromBaseUrl,
  probeExecSandboxCapability,
} from './exec-sandbox.js';
import { createToolInvokeHandler } from './reverse-tools.js';
import { createProcessSpawnHandler } from './reverse-spawn.js';
import { collectAmbientProxyEndpoints } from './proxy-detect.js';
import {
  buildEgressProxyPlan,
  decideEgressProxy,
  ensureEgressProxyExecutable,
  deriveWebEgressHosts,
  pickFreePort,
  recordEgressPosture,
  seatbeltHostEntry,
  seatbeltProfileCoversBaseUrl,
  setPlainEndpointRestarter,
  startEgressProxy,
  type EgressProxyHandle,
} from './egress-proxy.js';
import { WEB_TOOL_RPC_TIMEOUT_MS, webToolsEnabled, type ToolRouter } from '../tool-router.js';
import { ensureCodeScratchDir } from '../code-scratch.js';
import { sidecarWebSearchEnv } from '../storage/web-search-settings.js';
import { executeHostedWebSearch } from '../hosted-web-search.js';
import type { createApprovalBridge } from './reverse-approval.js';
import type { SidecarReverseHandler } from './types.js';
import { getProductConfig } from '../product-config.js';
import { resolvePlatformRuntime } from '@steerable/agent-runtime';

export interface HostSidecarDeps {
  store: ScopedStore;
  toolRouter: ToolRouter;
  broadcast?: (channel: string, payload: unknown) => void;
  /** W4-2 围栏：chatId → 项目家目录或无项目对话工作区。 */
  resolveProjectRoot: (chatId: string) => Promise<string | null>;
  /**
   * 额外只读根（会话附件目录、源文件夹）。只放宽 local_read_file，含子目录。
   */
  resolveAdditionalReadRoots?: (chatId: string) => string[] | Promise<string[]>;
  /**
   * 额外可写根（项目源文件夹）。放宽写入、编辑和命令 cwd，含各自子目录。
   */
  resolveAdditionalWriteRoots?: (chatId: string) => string[] | Promise<string[]>;
  /** 长期记忆工作区 scopeId：绑定项目取 folderPath，未绑定取 `'default'`。 */
  resolveMemoryWorkspaceId?: (chatId: string) => string | undefined | Promise<string | undefined>;
  /** W4-1 审批反向通道处理器（宿主审批弹窗的应答入口）。 */
  approvalHandler: ReturnType<typeof createApprovalBridge>['handler'];
  /**
   * W8：sidecar ask_user 工具的 `ask_user.request` 反向调用处理器
   * （renderer 问题卡片应答）。缺省时 ask_user 对宿主 fail-open 为空答。
   */
  askUserHandler?: SidecarReverseHandler;
  /**
   * P2b：sidecar 会话恢复时把记录里的 read-before-write 证据经
   * `read_state.seed` 推给宿主（桌面 LocalExecutor 的 readFileState）。
   * 缺省时宿主无读证据，自动 CAS 退化为仅依赖显式 expectedVersion。
   */
  readStateSeedHandler?: SidecarReverseHandler;
  onLogLine?: (line: string) => void;
}

let egressProxyRef: EgressProxyHandle | null = null;
let supervisorRef: SidecarSupervisor | null = null;
let sidecarGeneration = 0;
let hostSidecarDeps: HostSidecarDeps | null = null;
/** plain-http 端点。spawn 名单里没有它时，重启前写在这里，下一次 profile 带上。 */
let admittedPlainBaseUrl: string | undefined;
let spawnEgress: { hosts: string[] | undefined; webEgress: boolean } | null = null;
let restartInFlight: Promise<void> | null = null;
let restarting = false;

function withAdmittedPlain(hosts: string[] | undefined): string[] | undefined {
  if (!hosts) return hosts;
  const extra = seatbeltHostEntry(admittedPlainBaseUrl);
  if (!extra || hosts.includes(extra)) return hosts;
  return [...hosts, extra];
}

async function restartHostSidecar(): Promise<void> {
  const deps = hostSidecarDeps;
  if (!deps) return;
  if (restartInFlight) {
    await restartInFlight;
    return;
  }
  const run = (async () => {
    restarting = true;
    try {
      await shutdownHostSidecar();
      await startHostSidecar(deps);
    } finally {
      restarting = false;
    }
  })();
  restartInFlight = run;
  try {
    await run;
  } finally {
    if (restartInFlight === run) restartInFlight = null;
  }
}

setPlainEndpointRestarter(async (baseUrl) => {
  if (!hostSidecarDeps || !spawnEgress) return false;
  if (seatbeltProfileCoversBaseUrl(baseUrl, spawnEgress.hosts, spawnEgress.webEgress)) {
    return false;
  }
  const extra = seatbeltHostEntry(baseUrl);
  if (!extra) return false;
  admittedPlainBaseUrl = baseUrl;
  log.info(`[sidecar] restarting to admit ${extra}`);
  try {
    await restartHostSidecar();
  } catch (err) {
    log.warn('[sidecar] restart for plain endpoint failed', err);
    return false;
  }
  return seatbeltProfileCoversBaseUrl(
    baseUrl,
    spawnEgress?.hosts,
    spawnEgress?.webEgress ?? false,
  );
});

async function deriveSidecarEgressAllowList(): Promise<string[] | undefined> {
  const envList = (process.env.STEERABLE_SIDECAR_SANDBOX_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  if (envList.length > 0) return envList;
  const derived = deriveEgressAllowListFromBaseUrl(llmService.getSettings().baseUrl) ?? [];
  // W4-8: the sidecar's httpx stack honors ambient proxies (env vars, and
  // the macOS system proxy via getproxies). A configured proxy is an
  // effective egress point — without it in the allow-list, the sandbox
  // denies every LLM call for proxy users (found by dogfooding 2026-08-29:
  // system proxy 127.0.0.1:7890 hijacked even 127.0.0.1:11434 because
  // getproxies() does not surface the system bypass list).
  const proxies = await collectAmbientProxyEndpoints();
  const merged = withAdmittedPlain([...new Set([...derived, ...proxies])]) ?? [];
  if (merged.length === 0) {
    log.warn('[sidecar] cannot derive egress allow-list from provider baseUrl; outbound stays open');
    return undefined;
  }
  if (proxies.length > 0) {
    log.info(`[sidecar] egress allow-list includes ambient proxy: ${proxies.join(', ')}`);
  }
  return merged;
}

/**
 * W1.3.3（3.1a 起默认开）：把 sidecar 出网收敛到本机
 * steerable-egress-proxy 二进制。显式 `STEERABLE_EGRESS_PROXY=0` 退出。
 *
 * 两类自动回退到旧的 Seatbelt 端口级派生路径（加固永远不能弄断 LLM
 * 通路）：
 * - 检测到 ambient/系统代理：代理解析 CONNECT 后直连目标、无上游链，
 *   系统代理劫持类网络开了反而断网（deriveSidecarEgressAllowList 会把
 *   ambient 端点并进允许列表，见 W4-8）。
 * - 启动失败 / 派生不出任何代理条目。
 */
async function startEgressProxyIfEnabled(store: ScopedStore): Promise<{
  sandboxAllowedHosts?: string[];
  env?: NodeJS.ProcessEnv;
} | null> {
  try {
    const ambient =
      process.env.STEERABLE_EGRESS_PROXY === '0' ? [] : await collectAmbientProxyEndpoints();
    const decision = decideEgressProxy({ env: process.env, ambientProxies: ambient });
    if (!decision.start) {
      if (ambient.length > 0) {
        log.warn(
          `[egress-proxy] ambient proxy detected (${ambient.join(', ')}); ` +
            'the per-host proxy dials targets directly and cannot chain upstream — ' +
            'staying on port-level enforcement',
        );
      }
      recordEgressPosture(decision.posture);
      return null;
    }
    const settings = llmService.getSettings();
    const searchSettings = await store.getWebSearchSettings();
    const searchEnv = sidecarWebSearchEnv({
      processEnv: process.env,
      storedApiKey: searchSettings?.apiKey,
      storedProvider: searchSettings?.provider,
      llmBaseUrl: settings.baseUrl,
    });
    const executable = await ensureEgressProxyExecutable(path.dirname(fileURLToPath(import.meta.url)));
    if (!executable) {
      log.warn('[egress-proxy] steerable-egress-proxy binary was not found; staying on port-level enforcement');
      // Degraded, not disabled: the user's host allow-list is not enforced by
      // domain any more. Recorded so the CLI can warn on the first line of run.
      recordEgressPosture({
        mode: 'port-only-fallback',
        notice: 'egress_proxy_missing',
        reason: '未找到 steerable-egress-proxy 二进制，按主机管控未启用',
      });
      return null;
    }
    const plan = buildEgressProxyPlan({
      executable,
      port: await pickFreePort(),
      providerBaseUrl: settings.baseUrl,
      providerApiKey: settings.apiKey || undefined,
      // 3.1b/3.1d：web 工具的允许域名与 sidecar 应用层同源，并入代理
      // CONNECT 白名单——web_fetch/web_search 经 HTTPS_PROXY 走代理，
      // 不再是 confined 下的互斥禁用。
      webAllowedHosts: deriveWebEgressHosts({
        webTools: webToolsEnabled(),
        searchEnv,
        env: process.env,
      }),
    });
    if (!plan) {
      log.warn('[egress-proxy] no https endpoint derivable from provider baseUrl; staying on port-level enforcement');
      recordEgressPosture({
        mode: 'port-only-fallback',
        reason: '无法从 provider baseUrl 派生出 https 端点，按主机管控未启用',
      });
      return null;
    }
    egressProxyRef = await startEgressProxy(plan, (line) =>
      log.info('[egress-proxy]', line),
    );
    log.info(
      `[egress-proxy] per-host egress active via ${plan.proxyEndpoint} (allow: ${plan.proxiedHosts.join(', ')}${plan.broker ? `; credential broker for ${plan.broker.host}` : ''})`,
    );
    recordEgressPosture({ mode: 'per-host-proxy', reason: null });
    // 出网拓宽 ask 链路：控制端点端口 + token 注入 sidecar 环境。sidecar
    // 进程在沙箱外；其沙箱子进程的环境经白名单过滤（run_code 的
    // _child_environ），拿不到 token，无法自我拓宽。
    const controlEnv: NodeJS.ProcessEnv =
      plan.control && egressProxyRef.controlPort
        ? {
            STEERABLE_EGRESS_CONTROL_PORT: String(egressProxyRef.controlPort),
            [plan.control.tokenEnv]: plan.control.tokenValue,
            ...(getProductConfig().egressApproval === 'off'
              ? { STEERABLE_EGRESS_APPROVAL: 'off' }
              : {}),
          }
        : {};
    return {
      sandboxAllowedHosts: plan.sandboxAllowedHosts,
      // 小写 https_proxy 是 httpx/getproxies 的惯例键；两个都写以兼容
      // 只认大写的栈。broker 模式下 provider baseUrl 被改写成 http，
      // 所以 HTTP_PROXY 也要指到代理（凭证注入在代理侧完成）。
      // STEERABLE_EGRESS_CONFINED=1 标记"出网已收敛到代理"（W5-2）。只在
      // 这条成功路径上设置——启动失败的回退分支不写，sidecar 不会误以为
      // 自己被收敛。
      env: plan.broker
        ? {
            HTTPS_PROXY: plan.proxyUrl,
            https_proxy: plan.proxyUrl,
            HTTP_PROXY: plan.proxyUrl,
            http_proxy: plan.proxyUrl,
            STEERABLE_EGRESS_CONFINED: '1',
            ...controlEnv,
          }
        : {
            HTTPS_PROXY: plan.proxyUrl,
            https_proxy: plan.proxyUrl,
            STEERABLE_EGRESS_CONFINED: '1',
            ...controlEnv,
          },
    };
  } catch (err) {
    log.warn('[egress-proxy] start failed; falling back to port-level enforcement', err);
    egressProxyRef = null;
    recordEgressPosture({
      mode: 'port-only-fallback',
      reason: `按主机代理启动失败（${err instanceof Error ? err.message : String(err)}），已退回端口级`,
    });
    return null;
  }
}

/**
 * Wire the sidecar plugin registry into the host tool router.
 *
 * The `plugin.list` probe doubles as the availability check: on failure the
 * router is cleared (no plugin_* tools, no plugin-provided tools) and the
 * error is rethrown for the caller to log. On success the router gets the
 * plugin.* RPC seam plus a `tool.invoke` forwarder, then syncs the enabled
 * plugins' tool descriptors from `plugin.tools.describe`. Plugin tools run
 * only in the sidecar; approval already happened in its CoreLoop before a
 * call is forwarded here, hence `consentGranted`.
 *
 * @param supervisor Running sidecar supervisor.
 * @param toolRouter Host router that advertises and dispatches the tools.
 */
export async function wirePluginRegistry(
  supervisor: Pick<SidecarSupervisor, 'call' | 'invokeTool'>,
  toolRouter: ToolRouter,
): Promise<void> {
  try {
    await supervisor.call('plugin.list');
  } catch (err) {
    toolRouter.setPluginRpc(null);
    throw err;
  }
  toolRouter.setPluginRpc(
    (method, params) => supervisor.call(method, params),
    (name, args) =>
      supervisor.invokeTool(name, args, {
        consentGranted: true,
        timeoutMs: WEB_TOOL_RPC_TIMEOUT_MS,
      }),
  );
  await toolRouter.refreshPluginTools();
}

/**
 * Interpreter for `run_code` programs: explicit `STEERABLE_PYTHON` →
 * platform package → null (the tool stays unavailable).
 *
 * The platform package ships the same interpreter the sidecar uses, so an
 * installed CLI gets `run_code` without a second setup step.
 */
function resolveRunCodePython(): string | undefined {
  const explicit = process.env.STEERABLE_PYTHON?.trim();
  if (explicit) return explicit;
  const platform = resolvePlatformRuntime();
  return platform.kind === 'ok' && platform.runtime.runCodePython
    ? platform.runtime.runCodePython
    : undefined;
}

/**
 * The complete Python sidecar hosts the Rust CoreLoop and is mandatory.
 * Boot is registered synchronously so early RPC thin clients (skill-loader
 * et al.) can await it via whenSidecarSupervisor().
 */
export async function startHostSidecar(deps: HostSidecarDeps): Promise<void> {
  hostSidecarDeps = deps;
  const generation = ++sidecarGeneration;
  const pythonRunner = resolveRunCodePython();
  const runCodeEnabled = true;
  // ready 后的完整接线：注册全局 handle + reverse channels + web 工具握手。
  // 正常 boot 路径与「boot 失败后后台 restart 迟到就绪」路径共用。
  const wireSupervisor = async (supervisor: SidecarSupervisor): Promise<void> => {
    if (generation !== sidecarGeneration) {
      await supervisor.shutdown();
      return;
    }
    supervisorRef = supervisor;
    setSidecarSupervisor(supervisor);

    // A4 reverse channel: the sidecar-hosted CoreLoop asks this process to
    // execute tools (shell / files / MCP live here, not in Python).
    supervisor.onReverseRequest(
      'tool.invoke',
      createToolInvokeHandler({
        toolRouter: deps.toolRouter,
        store: deps.store,
        broadcast: deps.broadcast,
        onBlocked: (info) =>
          log.warn('[sidecar tool] blocked critical shell command', info),
        // W4-2: project-mode fence on the CoreLoop path — the sidecar's
        // tool.invoke carries context.chatId; resolve it to the project
        // root so ToolRouter's cwd/path confinement applies.
        resolveProjectRoot: deps.resolveProjectRoot,
        resolveAdditionalReadRoots: deps.resolveAdditionalReadRoots,
        resolveAdditionalWriteRoots: deps.resolveAdditionalWriteRoots,
        resolveMemoryWorkspaceId: deps.resolveMemoryWorkspaceId,
      }),
    );

    // W4-1: approval algebra reverse channel — the sidecar's
    // ApprovalExecutor(HostApprover) asks here; the renderer modal answers
    // via the host's decide endpoint (IPC in Electron, HTTP in BS).
    supervisor.onReverseRequest('approval.request', deps.approvalHandler);

    // W8: structured user questions — the sidecar-hosted ask_user tool asks
    // here; the renderer question card answers via the host's answer
    // endpoint (IPC in Electron, HTTP in BS).
    if (deps.askUserHandler) {
      supervisor.onReverseRequest('ask_user.request', deps.askUserHandler);
    }

    // P2b: on resume the sidecar rebuilds read-before-write evidence from
    // the durable record and pushes it here so the host's readFileState
    // survives process restarts (CC seed_read_state parity).
    if (deps.readStateSeedHandler) {
      supervisor.onReverseRequest('read_state.seed', deps.readStateSeedHandler);
    }

    // W4.1.1: confined-spawn reverse channel (Windows). The sidecar routes
    // here only when no local rewriter backend exists; the handler confines
    // via win-spawn-helper (restricted token + Job Object) and fails closed
    // on other platforms or when the helper is missing.
    supervisor.onReverseRequest('host.process.spawn', createProcessSpawnHandler());

    // Layer-3 态势：问出这台机器的逐 exec 后端真能达到哪一档强制，
    // `buildExecSandbox` 据此决定要不要 requireFull（见 exec-sandbox.ts）。
    await probeExecSandboxCapability(supervisor);

    // W5-2: web_search/web_fetch handshake. The single implementation lives
    // in the sidecar (web_tools.py); the host router carries schemas only
    // and forwards over `tool.invoke`. tool.list is the availability source
    // of truth — web_search registers only when a search backend is
    // configured, so an unconfigured deployment never advertises a broken
    // tool. Handshake failure degrades to "web tools absent", not a boot
    // failure.
    try {
      const advertised = webToolsEnabled() ? await supervisor.listToolNames() : [];
      const webNames = advertised.filter(
        (n): n is 'web_fetch' | 'web_search' => n === 'web_fetch' || n === 'web_search',
      );
      deps.toolRouter.setWebTools(
        (name, args) =>
          supervisor.invokeTool(name, args, {
            // Approval already happened in the sidecar's CoreLoop
            // (ApprovalExecutor → approval.request reverse channel) before
            // the call was delegated here.
            consentGranted: true,
            timeoutMs: WEB_TOOL_RPC_TIMEOUT_MS,
          }),
        webNames,
      );
      const searchSettings = await deps.store.getWebSearchSettings();
      const searchEnv = sidecarWebSearchEnv({
        processEnv: process.env,
        storedApiKey: searchSettings?.apiKey,
        storedProvider: searchSettings?.provider,
        llmBaseUrl: llmService.getSettings().baseUrl,
      });
      if (
        webNames.includes('web_search')
        && searchEnv.STEERABLE_WEB_SEARCH_PROVIDER === 'host'
        && !searchEnv.STEERABLE_WEB_SEARCH_API_KEY
      ) {
        deps.toolRouter.setHostedWebSearch(async (args) => {
          const query = typeof args.query === 'string' ? args.query : '';
          const max =
            typeof args.max_results === 'number' ? args.max_results : 8;
          return executeHostedWebSearch(query, max, llmService.getSettings());
        });
      } else {
        deps.toolRouter.setHostedWebSearch(null);
      }
      log.info(`[sidecar] web tools available: ${webNames.join(', ') || '(none)'}`);
    } catch (err) {
      log.warn('[sidecar] web tool handshake failed; web tools unavailable this session', err);
    }

    // 插件生命周期：sidecar 的 plugin.* RPC 由 PluginRegistry 背书（__main__
    // 缺省接线）。模型面是 tool-router 的 plugin_* 工具（deferred 层，经
    // tool_search 发现）；这里注入直调缝。握手失败降级为工具缺席，不阻塞 boot。
    try {
      await wirePluginRegistry(supervisor, deps.toolRouter);
      log.info('[sidecar] plugin registry wired; plugin_* tools available');
    } catch (err) {
      log.warn('[sidecar] plugin registry unavailable; plugin_* tools hidden this session', err);
    }

    log.info('[sidecar] ready', supervisor.getBootSnapshot());
  };
  const boot = (async (): Promise<SidecarSupervisor | null> => {
    try {
      const egressProxy = await startEgressProxyIfEnabled(deps.store);
      // W2.6.1: durable sessions/traces/history in a zero-dependency
      // sqlite database under ~/.steerable — the one root the Seatbelt
      // profile already allows writes to; userData would be denied.
      // Path is per-flavor / env-overridable — see resolveSidecarStoragePath.
      const storagePath = resolveSidecarStoragePath();
      // W4-3: sandbox default-on. This list is fixed at spawn. HTTPS hosts
      // are added at runtime via allowEgressForBaseUrl. plain-http (Ollama)
      // cannot, so that path restarts the sidecar with the new host appended.
      const sandboxAllowedHosts = withAdmittedPlain(
        egressProxy?.sandboxAllowedHosts ?? (await deriveSidecarEgressAllowList()),
      );
      // egress-proxy 模式下不开 web-egress（*:80/443 会架空代理的按主机
      // 名单）：web 工具改走代理（HTTPS_PROXY），代理白名单与 sidecar
      // 应用层域名名单同源（3.1b/3.1d）。
      const sandboxWebEgress = webToolsEnabled() && !egressProxy;
      const supervisor = await SidecarSupervisor.start({
        args: [
          '--storage-path',
          storagePath,
        ],
        // 当 storage path 落在 ~/.steerable 之外（BS 模式 DEEPPATH_USER_DATA_DIR、
        // 测试 tmpdir、显式 STEERABLE_SIDECAR_STORAGE_PATH）时，沙箱必须显式
        // 授予该目录写权限，否则 sidecar 打不开 sessions.db/sessions.lock。
        // Code snippets land in os.tmpdir()/agent-shell-code. Linux replaces
        // /tmp with a private tmpfs, so that directory must be a process
        // writable root or the per-command Landlock rules cannot open it.
        sandboxWritableRoots: [path.dirname(storagePath), ensureCodeScratchDir()],
        sandboxAllowedHosts,
        sandboxWebEgress,
        // 3.1b：代理模式下 web_fetch 的 SSRF 预检仍在沙箱内做 DNS（抓取
        // 本身走代理隧道），所以只放行解析器 socket——无 IP 可达性。
        sandboxAllowResolver: webToolsEnabled() && Boolean(egressProxy),
        env: {
          ...egressProxy?.env,
          ...sidecarWebSearchEnv({
            processEnv: process.env,
            storedApiKey: (await deps.store.getWebSearchSettings())?.apiKey,
            storedProvider: (await deps.store.getWebSearchSettings())?.provider,
            llmBaseUrl: llmService.getSettings().baseUrl,
          }),
          // P1: offer the sidecar's run_code (programmatic tool calls) to the
          // model. The sidecar registers + advertises it; the desktop's
          // tool-router forwards the call back over the reverse channel.
          STEERABLE_RUN_CODE: runCodeEnabled ? '1' : '0',
          ...(pythonRunner ? { STEERABLE_PYTHON: pythonRunner } : {}),
          // P3: conversational JS PTC (run_js/wait_js). The sidecar spawns a
          // long-lived Node worker. Browser and Tauri desktop hosts both run
          // under the pinned Node runtime, so process.execPath is directly
          // executable by the sidecar.
          STEERABLE_PTC_JS: '1',
          STEERABLE_PTC_NODE: process.execPath,
          // Phase 29: read-only local paths for host-synced model catalog cache
          // and optional user overrides. Sidecar never fetches models.dev directly.
          STEERABLE_MODEL_CATALOG_CACHE_PATH: resolveModelCatalogCachePath(getUserDataDir()),
          STEERABLE_MODEL_CATALOG_OVERRIDES_PATH: resolveModelCatalogOverridesPath(getUserDataDir()),
        },
        onLogLine: (line) => (deps.onLogLine ?? ((l) => log.info('[sidecar]', l)))(line),
      }, (created) => {
        if (generation === sidecarGeneration) {
          supervisorRef = created;
        } else {
          void created.shutdown();
        }
      });
      spawnEgress = { hosts: sandboxAllowedHosts, webEgress: sandboxWebEgress };
      await wireSupervisor(supervisor);
      return supervisor;
    } catch (err) {
      log.error('[sidecar] failed to start; Python sidecar is required', err);
      setSidecarSupervisor(null);
      const late = (err as SidecarBootFailure).supervisor;
      if (late) {
        await late.shutdown();
      }
      throw err;
    }
  })();
  setSidecarSupervisorPending(boot);
  await boot;
}

/** 宿主退出钩子：停 supervisor + egress proxy。幂等。 */
export async function shutdownHostSidecar(): Promise<void> {
  sidecarGeneration += 1;
  // Drop the resolved boot promise before the process exits so waiters do
  // not observe the supervisor being stopped. A restart keeps the admitted
  // plain-http endpoint so the next spawn's profile includes it.
  setSidecarSupervisorPending(null);
  if (!restarting) {
    admittedPlainBaseUrl = undefined;
    spawnEgress = null;
    hostSidecarDeps = null;
  }
  if (supervisorRef) {
    const supervisor = supervisorRef;
    supervisorRef = null;
    setSidecarSupervisor(null);
    await supervisor.shutdown();
  }
  if (egressProxyRef) {
    egressProxyRef.stop();
    egressProxyRef = null;
  }
}

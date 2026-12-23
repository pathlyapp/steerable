/**
 * Host-neutral bridge used by the renderer in desktop and browser modes.
 *
 * Implementations are `tauri-bridge.ts` (desktop) and `http-bridge.ts`
 * (browser server); both must satisfy {@link HostBridge}.
 * Callers use `window.steerableHost` and `getHostBridge()`.
 */

import type { SSEEvent } from '@steerable/agent-protocol';
import { getHttpBridge } from './http-bridge';
import { getTauriBridge } from './tauri-bridge';

export type LocalBackendRequestInput = {
  method: string;
  path: string;
  body?: unknown;
};

export type LocalBackendBinaryRequestInput = {
  method?: 'GET' | 'POST';
  path: string;
  body?: unknown;
  signal?: AbortSignal;
};

export interface LocalBackendBinaryResponse {
  status: number;
  headers: Headers;
  arrayBuffer: () => Promise<ArrayBuffer>;
  blob: () => Promise<Blob>;
}

export type LocalBackendStreamEvent =
  | { type: 'data'; chunk: string; parsed?: SSEEvent }
  | { type: 'end'; status: number }
  | { type: 'error'; error: string };

/**
 * W4-1: mirror of the approval algebra's decision variants
 * (`steerable_agent_runtime.approval.APPROVAL_KINDS` minus `timed_out`,
 * which the sidecar synthesizes itself on timeout).
 */
export type ApprovalDecisionKind =
  | 'allow_once'
  | 'allow_for_session'
  | 'allow_always'
  | 'deny_once'
  | 'deny_for_session'
  | 'deny_always'
  | 'abort';

export interface ApprovalPromptRequest {
  requestId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  mode: string;
  category: string;
  round: number;
  /** 发起审批的对话。缺省时卡片不绑定会话（旧请求）。 */
  chatId?: string;
  /** 已按当前语言解析的类别名。缺省时类别就是工具名。 */
  categoryLabel?: string;
  /** shell 的 cwd 在该对话可写目录之外。 */
  outsideWorkspace?: boolean;
  /**
   * `workspace`：没有绑定项目，cwd 在对话工作区外。
   * 缺省时用项目外的说明（可加为源文件夹）。
   */
  outsideWorkspaceKind?: 'workspace';
  /**
   * 命令沙箱是否还在。`false` 时不说写入会被拒绝。
   * 缺省保持旧 sidecar 的说明。
   */
  sandboxEnforced?: boolean;
  /** `'outward'` forces per-invocation human confirmation with no remembered grants. */
  checkpoint?: 'standard' | 'outward';
  /** Lexical dangerous-command match. Session and always grants stay hidden. */
  dangerousReason?: string;
  /** Safe command prefix the overflow menu can persist. */
  suggestedCommandPrefix?: string[];
  /** Folder the primary action can grant for the rest of this chat. */
  suggestedDirectoryGrant?: string;
  /** Snippet packages that are not installed yet. Empty means none are missing. */
  missingPackages?: string[];
}

/** Extra fields a card can send with a decision. */
export interface ApprovalDecisionExtras {
  grantDirectory?: string;
  amendment?: {
    decision: 'allow' | 'deny';
    commandPrefix?: string[];
  };
}

/**
 * W8: mirror of the sidecar's `ask_user.request` reverse-call payload
 * (`HostAskUserHandler` in steerable_sidecar.host_tools). `questions`
 * entries match `AskUserQuestionsPayload['questions'][number]` from
 * `@steerable/agent-protocol`; kept structurally typed here so the
 * renderer's compile graph stays free of main-process imports.
 */
export interface AskUserPromptRequest {
  requestId: string;
  intro: string;
  questions: Array<Record<string, unknown>>;
  /** 发起提问的对话。缺省时卡片不绑定会话（旧请求）。 */
  chatId?: string;
}

/**
 * Mirror of `TerminalSession` / `TerminalSpawnOptions` in
 * `src/terminal-manager.ts`. Kept inline (rather than cross-imported)
 * for the same reason as the rest of this file — we don't want the
 * renderer's compile graph to pull in main-process modules.
 */
export interface TerminalSession {
  id: string;
  shell: string;
  pid: number;
  cwd: string;
  cols: number;
  rows: number;
}

export interface TerminalSpawnOptions {
  shell?: string;
  cwd?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
}

export type AppReleasePhase =
  | 'disabled'
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'error';

/**
 * 桌面版本与更新。`version` 是当前安装版本，`availableVersion` 是待安装版本。
 * 与主进程 `AppReleaseSnapshot` 对齐。
 */
export interface AppReleaseSnapshot {
  version: string;
  enabled: boolean;
  phase: AppReleasePhase;
  availableVersion?: string;
  percent?: number;
  message?: string;
  releaseNotes?: string;
}

export type PythonRunnerPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'ready'
  | 'error';

export interface PythonRunnerSnapshot {
  supported: boolean;
  source: 'default' | 'url' | 'local';
  phase: PythonRunnerPhase;
  percent?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  message?: string;
  defaultUrl?: string;
  configuredUrl?: string;
  activeRunner?: string;
  configuredRunner?: string;
  restartRequired: boolean;
}

export interface HostClipboardFile {
  name: string;
  path?: string;
  dataBase64?: string;
  mime?: string;
}

export interface HostClipboard {
  text: string;
  files: HostClipboardFile[];
}

export interface HostBridge {
  runtime: 'local';
  platform: NodeJS.Platform;
  local?: {
    selectDirectory: (options?: {
      title?: string;
    }) => Promise<{ canceled: boolean; filePaths: string[] }>;
    saveTextFile?: (options: {
      title?: string;
      defaultPath?: string;
      content: string;
    }) => Promise<{ canceled: boolean; filePath?: string }>;
    /** 截取窗口（或指定 DIP 区域）并写入系统剪贴板。 */
    captureScreenshot: (rect?: {
      x: number;
      y: number;
      width: number;
      height: number;
    }) => Promise<
      | { success: true; width: number; height: number }
      | { success: false; error: string }
    >;
  };
  localBackend: {
    request: <T>(input: LocalBackendRequestInput) => Promise<T>;
    requestBinary?: (
      input: LocalBackendBinaryRequestInput,
    ) => Promise<LocalBackendBinaryResponse>;
    resolveAuthorizedFetch?: (path: string) => {
      url: string;
      headers: Record<string, string>;
    };
    startStream: (
      input: LocalBackendRequestInput,
      onEvent: (payload: LocalBackendStreamEvent) => void,
    ) => Promise<string | null>;
    cancelStream: (streamId: string) => void;
    /**
     * 轮中转向：注入一条用户消息到运行中的 CoreLoop 回合；false = 无可转向回合。
     * `execPolicy` 改这一回合后面的命令沙箱（工作区 / 完整权限）。
     */
    steerChat?: (
      chatId: string,
      content: string,
      options?: { execPolicy?: 'workspace' | 'full' },
    ) => Promise<boolean>;
  };
  /** 会话附件：把源文件路径 / base64 字节拷贝进会话空间（`attachments:save`）。 */
  attachments?: {
    save: (input: {
      chatId: string;
      files: Array<{ path?: string; name?: string; data?: string }>;
    }) => Promise<{
      files: Array<{ name: string; path: string; size: number; error?: string }>;
    }>;
  };
  /**
   * Desktop menu — `Cmd+N` fires `menu:new-chat`. Renderer subscribes via
   * `onMenuNewChat(cb)` and must call `offMenuNewChat()` on unmount
   * so a remounted AgentSidebar does not keep the previous callback.
   */
  /** 把当前界面语言告诉桌面壳，以便重建应用菜单。浏览器预览里没有。 */
  setLocale?: (locale: string) => void;
  onMenuNewChat?: (callback: () => void) => void;
  offMenuNewChat?: () => void;
  /**
   * App menu IPC — `Cmd+T` / 视图 → 打开终端 fires `menu:open-terminal`.
   * The terminal is a toggleable panel inside AgentLayout (not a separate
   * window, not a route), so the renderer just flips layout state. Same
   * subscribe/off pairing as `onMenuNewChat`.
   */
  onMenuOpenTerminal?: (callback: () => void) => void;
  offMenuOpenTerminal?: () => void;
  /**
   * App menu IPC — `Cmd+V` / 编辑 → 粘贴 fires `menu:paste`.
   * WKWebView does not expose that pasteboard to the page, so the host reads
   * it before emitting the event.
   */
  onMenuPaste?: (callback: (clipboard: HostClipboard) => void) => void;
  offMenuPaste?: () => void;
  /**
   * OS pasteboard. `files` are copied paths or a screenshot PNG.
   * Text is empty when the pasteboard holds files, so the path is not
   * inserted into the composer as well.
   */
  readClipboard?: () => Promise<HostClipboard>;
  /** Plain text from the OS pasteboard. Empty when the clipboard has no text. */
  readClipboardText?: () => Promise<string>;
  /**
   * Desktop webview zoom, 0.8–2 in steps of 0.1. Absent in the browser.
   * The page then stores the same range and scales the document with
   * `--agent-ui-scale`. Do not also register the desktop zoom shortcuts.
   */
  getZoom?: () => Promise<number>;
  setZoom?: (scale: number) => Promise<number>;
  onZoomChanged?: (callback: (payload: { scale: number }) => void) => () => void;
  /**
   * 异步 AI 标题就绪通知。Backend 在每条 chat 首条助手回复完成后 fire-and-forget
   * 跑 LLM 生成标题；完成时通过这个通道把 `{chatId, title}` 推过来。返回的函数
   * 解除订阅（preload 用 add/remove 配对，不是 removeAllListeners——可以多处订阅）。
   */
  onChatTitleUpdated?: (
    callback: (payload: { chatId: string; title: string }) => void,
  ) => () => void;
  /**
   * 回合追问建议就绪。Backend 在助手回复完成后推 `{chatId, messageId, suggestions}`
   * （先启发式、后 LLM 替换）。返回解除订阅函数。
   */
  onSuggestedReplies?: (
    callback: (payload: {
      chatId: string;
      messageId: string;
      suggestions: string[];
    }) => void,
  ) => () => void;
  /**
   * 会话补建通知。Backend 在「向一个本地不存在的 chatId 首次发送」时按 URL
   * 里的 id 现场补建会话（见 router.handleStream），随后广播 `chat-created`
   * （{chatId, agentId}）；渲染端据此 refresh 一次侧栏，避免"URL 能聊、列表
   * 里却找不到这条会话"。返回解除订阅函数。
   */
  onChatCreated?: (
    callback: (payload: { chatId: string; agentId?: string | null }) => void,
  ) => () => void;
  /**
   * 会话有了新的活动时间（写入消息或改会话）。载荷是 `{chatId, updatedAt}`。
   * 侧边栏据此改内存里的时间并重排，不整表刷新。
   */
  onChatActivity?: (
    callback: (payload: { chatId: string; updatedAt: string }) => void,
  ) => () => void;
  /**
   * 另一个进程提交了宿主库。侧栏据此重新拉会话列表。
   * 载荷为空；渲染端不依赖里面的字段。
   */
  onStoreChanged?: (callback: () => void) => () => void;
  /**
   * 4.6a 后台任务状态推送。任务到达终态或 worktree 合并/丢弃完成时主进程
   * 广播；载荷只有 chatId/taskId，面板收到后重新拉列表。
   */
  onTaskUpdated?: (
    callback: (payload: { chatId: string; taskId: string }) => void,
  ) => () => void;
  /**
   * 场景包广播事件订阅（3.1 通用化）：按通道名订阅主进程/BS 后端的
   * 广播事件，载荷由订阅方（包）自行收窄校验。shell 不知道包的事件
   * 语义——包的通道名约定带包前缀（如 `<pack>:updated`）。返回解除
   * 订阅函数。
   */
  onPackEvent?: (
    channel: string,
    callback: (payload: unknown) => void,
  ) => () => void;
  /**
   * 后台任务推理时间线推送。任务流的 reasoning / 工具 / 文本增量经主进程
   * 广播；右侧过程栏订阅后不用轮询。
   */
  onTaskProcess?: (
    callback: (payload: {
      chatId: string;
      taskId: string;
      timeline: unknown;
      live: boolean;
    }) => void,
  ) => () => void;
  /**
   * W4-1 审批代数：sidecar ApprovalExecutor 的请示经主进程广播到 renderer。
   * onRequest 订阅返回 unsubscribe；decide 把用户的 7 变体决定送回主进程。
   */
  approval?: {
    onRequest: (callback: (request: ApprovalPromptRequest) => void) => () => void;
    onResolved?: (
      callback: (payload: { requestIds: string[] }) => void,
    ) => () => void;
    decide: (decision: {
      requestId: string;
      kind: ApprovalDecisionKind;
      reason?: string;
      grantDirectory?: string;
      amendment?: ApprovalDecisionExtras['amendment'];
    }) => Promise<{ ok?: boolean; resolvedIds?: string[] } | void>;
    pending: () => Promise<ApprovalPromptRequest[]>;
  };
  /**
   * W8 结构化提问：sidecar ask_user 工具的请示经主进程/BS 服务器广播到
   * renderer。onRequest 订阅返回 unsubscribe；answer 把答案映射送回
   * （空映射 = 用户未作答，模型自行推进）。
   */
  askUser?: {
    onRequest: (callback: (request: AskUserPromptRequest) => void) => () => void;
    answer: (reply: {
      requestId: string;
      answers: Record<string, string | string[]>;
    }) => Promise<void>;
    pending: () => Promise<AskUserPromptRequest[]>;
  };
  terminal?: {
    /** Reattach to the shared primary and replay its recent output. */
    ensure: (options?: TerminalSpawnOptions) => Promise<TerminalSession>;
    /** The separate shell lives until it exits or its panel aborts the connection. */
    openSeparate?: (options: TerminalSpawnOptions, signal: AbortSignal) => Promise<{ id: string; closed: Promise<void> }>;
    write: (id: string, data: string) => Promise<boolean>;
    resize: (id: string, cols: number, rows: number) => Promise<boolean>;
    onData: (
      callback: (payload: { sessionId: string; chunk: string }) => void,
    ) => () => void;
    onExit: (
      callback: (payload: {
        sessionId: string;
        code: number;
        signal: string | null;
      }) => void,
    ) => () => void;
  };
  /**
   * 桌面版本与更新。Tauri 提供；浏览器预览没有这一段。
   */
  app?: {
    snapshot: () => Promise<AppReleaseSnapshot>;
    check: () => Promise<AppReleaseSnapshot>;
    install: () => Promise<AppReleaseSnapshot>;
    onState: (callback: (snapshot: AppReleaseSnapshot) => void) => () => void;
  };
  /** Desktop-only Python child interpreter management for run_code. */
  pythonRunner?: {
    snapshot: () => Promise<PythonRunnerSnapshot>;
    download: (url?: string) => Promise<PythonRunnerSnapshot>;
    cancel: () => Promise<PythonRunnerSnapshot>;
    pickLocal: () => Promise<string | null>;
    useLocal: (path: string) => Promise<PythonRunnerSnapshot>;
    useDefault: () => Promise<PythonRunnerSnapshot>;
    restart: () => Promise<void>;
    onState: (callback: (snapshot: PythonRunnerSnapshot) => void) => () => void;
  };
  // 场景包的 invoke 命名空间（如包 preload 贡献的 `<pack>` / `<pack>Mock`）
  // 不进本接口——包用自己的结构化收窄访问器（见各包 web/bridge.ts），
  // shell 桥接口保持产品中立（3.1）。
}

declare global {
  interface Window {
    steerableHost?: HostBridge;
    __TAURI_INTERNALS__?: object;
    /**
     * BS server 托管 index.html 时注入的引导信息。存在且没有 Tauri
     * 内部对象时，`getHostBridge()` 返回 HTTP 实现。
     */
    __DEEPPATH_BS__?: {
      platform: NodeJS.Platform;
      flavor: string;
      brandName: string;
    };
  }
}

export function getHostBridge(): HostBridge | null {
  if (typeof window === 'undefined') return null;
  if (window.steerableHost) return window.steerableHost;
  if (window.__TAURI_INTERNALS__ && window.__DEEPPATH_BS__) {
    return getTauriBridge();
  }
  if (window.__DEEPPATH_BS__) return getHttpBridge();
  return null;
}

/** True when the page can call the Node host, including browser mode. */
export function hasHostBridge(): boolean {
  return getHostBridge() !== null;
}

export function isDesktopHost(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    window.steerableHost || (window.__TAURI_INTERNALS__ && window.__DEEPPATH_BS__),
  );
}

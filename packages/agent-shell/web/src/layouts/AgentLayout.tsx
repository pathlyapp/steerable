import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Outlet, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useSelectionScopeIsolation } from '@/hooks/useSelectionScopeIsolation';
import { LuBlocks, LuPanelLeftOpen, LuSettings, LuSquarePen } from 'react-icons/lu';
import { AgentSidebar } from '@/components/AgentSidebar';
import { useAppRelease } from '@/components/SidebarRelease';
import { SettingsSidebar } from '@/components/settings/SettingsSidebar';
import {
  buildSettingsNavEntries,
  resolveSettingsRoute,
} from '@/components/settings/settings-registry';
import { TerminalPanel } from '@/components/TerminalPanel';
import { RightPanelTabBar } from '@/layouts/RightPanelTabBar';
import { TaskProcessPanel, type InspectedTask } from '@/components/chat/TaskProcessPanel';
import { AskUserPromptProvider } from '@/components/chat/AskUserPromptProvider';
import { ApprovalPromptProvider } from '@/components/chat/ApprovalPromptProvider';
import { InsightsConsentBanner } from '@/components/settings/InsightsSettingsPanel';
import { SafeRecoveryBanner } from '@/components/SafeRecoveryBanner';
import {
  fetchActiveApplication,
  isSafeRecoveryMode,
  type ActiveApplicationState,
  type HiddenNavItem,
} from '@/lib/safe-mode';
import { trackBehavior } from '@/lib/insights';
import { getHostBridge, hasHostBridge } from '@/lib/host-bridge';
import { deleteChatIfEmpty, pruneEmptyChats } from '@/lib/local-api';
import { PORTABLE_CHATS_CHANGED_EVENT } from '@/lib/portable';
import { getPackChatSlots, getPackTopBanners, type PackChatSlotContribution } from '@/packs/registry';
import {
  useChatsAndAgents,
  type UseChatsAndAgentsResult,
} from '@/hooks/useChatsAndAgents';
import {
  hasGeneralSettingsChrome,
  hostToolChrome,
  sanitizeRightPanelKind,
  settingsChrome,
} from '@/lib/host-tools';
import { t } from '@/i18n';
import { BRAND_NAME, getBrandSidebarMinWidth } from '@/brand';
import {
  MacCollapsedToolbarProvider,
  MacWindowChromeProvider,
  useMacWindowChrome,
  WindowsCaptionControls,
} from '@/lib/mac-window-chrome';
import { chatWindowTitle } from '@/lib/chat-row-keys';
import {
  closeRightPanelTab,
  collapseRightPanel,
  createRightPanelTab,
  expandRightPanel,
  followRightPanelTab,
  openRightPanelTab,
  parseRightPanelMap,
  revealDeliverableRightPanelTab,
  revealRightPanelTab,
  serializeRightPanelMap,
  shouldMountRightPanelTab,
  toggleRightPanelEntry,
  type RightPanelMap,
  type RightPanelTabRecord,
  type RightPanelTabTarget,
  type RightPanelTabs,
} from '@/layouts/right-panel-tabs';
import {
  parseLegacyChatSlotTabId,
  subscribeChatSlotFollows,
  subscribeChatSlotRequests,
  subscribeChatSlotReveals,
  type ChatSlotRequest,
} from '@/layouts/request-chat-slot';

export { parseRightPanelMap };
export type { RightPanelMap, RightPanelTabs };

/**
 * AgentLayout wraps `/agent`, `/agent/:chatId`, and `/` (default) with a
 * **resizable** sidebar + main content area. Pack-registered debug viewers
 * lives OUTSIDE this layout in main.tsx, mounted directly under AppShell
 * (it's loaded by its own dedicated native window).
 *
 * The chat/agents data lives at this layout level so the sidebar and any
 * child route (chat header, future chat info panel) all share one cache.
 * Children read it via `useOutletContext<AgentOutletContext>()`.
 *
 * Terminal panel:
 *   - Codex-style integrated terminal — a toggleable column BESIDE the
 *     chat content (not a route, not a separate window), so the xterm
 *     view stays mounted while the user switches chats. Toggled from the
 *     sidebar 终端 button or Cmd+T (`menu:open-terminal`, subscribed in
 *     AgentSidebar). Open state + width persist to localStorage.
 *     Agent shell commands still run in the shared PTY; the panel is not
 *     auto-opened when that happens.
 *   - Closing the panel only unmounts the xterm VIEW; the PTY session is
 *     a main-process singleton and keeps running. Reopening replays the
 *     output buffer via `terminal:ensure`.
 *
 * Sidebar width:
 *   - Drag the handle (between sidebar + content) to resize.
 *   - Double-click the handle to reset to DEFAULT_SIDEBAR_WIDTH.
 *   - Width is persisted to localStorage so each user has a stable layout
 *     across sessions. Bounded by [MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH].
 *   - Body cursor + user-select are locked during drag to prevent text
 *     selection flicker while the user is dragging across chat rows.
 *   - The sidebar can be COLLAPSED entirely (header button in
 *     AgentSidebar) — a slim rail with an expand button takes its place.
 *     Collapse state is persisted too (`SIDEBAR_COLLAPSED_KEY`).
 *
 * Matches `deeppath/apps/web/src/app/agent/page.tsx`'s old resize ergonomics
 * verbatim. Width key intentionally namespaced under `deeppath.agent.*`
 * so it stays the same value the cloud sibling persists — users hopping
 * between the two won't lose their preferred width.
 */
const SIDEBAR_WIDTH_KEY = 'deeppath.agent.sidebarWidth';
const SIDEBAR_COLLAPSED_KEY = 'deeppath.agent.sidebarCollapsed';
const DEFAULT_SIDEBAR_WIDTH = 244;
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 420;

function sidebarWidthFloor(): number {
  return getBrandSidebarMinWidth() ?? DEFAULT_SIDEBAR_WIDTH;
}

function readSidebarWidth(): number {
  const floor = sidebarWidthFloor();
  let next = floor;
  try {
    const saved = window.localStorage.getItem(SIDEBAR_WIDTH_KEY);
    if (saved) {
      const n = parseInt(saved, 10);
      if (!Number.isNaN(n) && n >= MIN_SIDEBAR_WIDTH && n <= MAX_SIDEBAR_WIDTH) {
        next = Math.max(n, floor);
      }
    }
  } catch {
    /* ignore */
  }
  return next;
}

const TERMINAL_OPEN_KEY = 'deeppath.agent.terminalOpen';
const RIGHT_PANEL_KEY = 'deeppath.agent.rightPanel.v2';
const LEGACY_RIGHT_PANEL_KEY = 'deeppath.agent.rightPanel';
const TERMINAL_WIDTH_KEY = 'deeppath.agent.terminalWidth';
const DEFAULT_TERMINAL_WIDTH = 520;
const MIN_TERMINAL_WIDTH = 300;
const MAX_TERMINAL_WIDTH = 960;

export const MIN_CHAT_PANEL_WIDTH = 320;
const OUTER_HORIZONTAL_PADDING = 12; // p-1.5 (6px left + 6px right)
const SPLITTER_WIDTH = 4; // w-1
const COLLAPSED_RAIL_WIDTH = 40; // w-10

export function computeMaxRightPanelWidth(input: {
  viewportWidth: number;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  flushChrome?: boolean;
}): number {
  const splitterWidth = input.flushChrome ? 0 : SPLITTER_WIDTH;
  const outerPadding = input.flushChrome ? 0 : OUTER_HORIZONTAL_PADDING;
  const collapsedWidth = input.flushChrome ? 0 : COLLAPSED_RAIL_WIDTH;
  const leftOccupied = input.sidebarCollapsed
    ? collapsedWidth
    : input.sidebarWidth + splitterWidth;
  const availableForRight =
    input.viewportWidth -
    leftOccupied -
    outerPadding -
    MIN_CHAT_PANEL_WIDTH -
    splitterWidth;
  return Math.min(MAX_TERMINAL_WIDTH, Math.max(MIN_TERMINAL_WIDTH, availableForRight));
}

export function clampRightPanelWidthForViewport(input: {
  desiredWidth: number;
  viewportWidth: number;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  flushChrome?: boolean;
}): number {
  const maxRight = computeMaxRightPanelWidth(input);
  return Math.min(maxRight, Math.max(MIN_TERMINAL_WIDTH, input.desiredWidth));
}

export function computeMaxSidebarWidth(input: {
  viewportWidth: number;
  rightPanelOpen: boolean;
  rightPanelWidth: number;
  flushChrome?: boolean;
}): number {
  if (!input.rightPanelOpen) return MAX_SIDEBAR_WIDTH;
  const splitterWidth = input.flushChrome ? 0 : SPLITTER_WIDTH;
  const outerPadding = input.flushChrome ? 0 : OUTER_HORIZONTAL_PADDING;
  const rightOccupied = input.rightPanelWidth + splitterWidth;
  const availableForSidebar =
    input.viewportWidth -
    outerPadding -
    MIN_CHAT_PANEL_WIDTH -
    splitterWidth -
    rightOccupied;
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, availableForSidebar));
}

/** 当前看见的标签。null = 这一侧没有打开的标签。 */
export type RightPanelState = string | null;

function contentTitle(contentId: string, fallback: string): string {
  if (contentId.startsWith('/') || /^[A-Za-z]:[\\/]/.test(contentId)) {
    const parts = contentId.split(/[/\\]/);
    return parts.at(-1) || fallback;
  }
  try {
    const url = new URL(contentId);
    return url.pathname.split('/').filter(Boolean).at(-1) || url.hostname || fallback;
  } catch {
    return fallback;
  }
}

/** 从聊天页外把一段内容作为普通用户消息发进当前会话（包槽位的 fallback 通道）。 */
export type ChatMessageSender = (input: {
  content: string;
  metadata?: Record<string, unknown>;
}) => boolean | void | Promise<boolean | void>;

export type AgentOutletContext = UseChatsAndAgentsResult & {
  /** AgentPage 挂载时注册它的 handleSubmit，供包槽位面板 fallback 发送。 */
  registerChatMessageSender: (fn: ChatMessageSender | null) => void;
  /** 发送普通用户消息到当前聊天；未注册时返回 false。 */
  sendChatMessage: ChatMessageSender;
  inspectTask: (task: InspectedTask) => void;
  /** 包槽位（如文档预览）：入口渲染在 chat 标题栏，状态按会话隔离。 */
  chatSlots: readonly PackChatSlotContribution[];
  /** 当前会话正在看的右侧标签（null = 整栏关着或收起）。 */
  rightPanel: RightPanelState;
  /** 当前会话已经打开且正在显示的标签，顺序与标签条一致。 */
  openPanelIds: readonly string[];
  /** 右侧整栏收起或尚未打开时，当前会话后台待预览的标签数。 */
  hiddenPanelCount: number;
  /** 右侧整栏收起时待预览的激活标签标题。 */
  hiddenPanelTitle: string | null;
  /** 标题栏开关：整栏收着或空着时打开。 */
  onOpenRightPanel: () => void;
  /** 当前应用隐藏的导航项列表（供设置页与侧栏保持一致裁剪）。 */
  hiddenNavItems?: readonly HiddenNavItem[];
  /** 退出设置页并返回上一次聊天路由。 */
  onExitSettings?: () => void;
};

function AgentLayoutContent() {
  const data = useChatsAndAgents();
  const navigate = useNavigate();
  const location = useLocation();
  const { chatId } = useParams<{ chatId?: string }>();
  const currentChatTitle = chatId
    ? data.chats.find((chat) => chat.id === chatId)?.title
    : undefined;
  useEffect(() => {
    document.title = chatWindowTitle(currentChatTitle, BRAND_NAME);
  }, [currentChatTitle]);

  // ── 包槽位 fallback 发送通道：AgentPage 注册 handleSubmit，包面板（如
  // PPT 单页修改在 sidecar 未就绪时）经 sendChatMessage 退回主聊天发送。
  const chatMessageSenderRef = useRef<ChatMessageSender | null>(null);
  const registerChatMessageSender = useCallback((fn: ChatMessageSender | null) => {
    chatMessageSenderRef.current = fn;
  }, []);
  const sendChatMessage = useCallback<ChatMessageSender>((input) => {
    const fn = chatMessageSenderRef.current;
    if (!fn) return false;
    return fn(input);
  }, []);

  // 订阅后台 AI 标题异步更新。Backend 在 chat 第一条回复完成后 fire-and-forget
  // 跑 LLM 生成标题，完成时通过 IPC 广播 `chat-title-updated`。这里就近 patch
  // sidebar 的标题——不打后端、不 refresh 列表（避免重置分页）。
  //
  // 放在 layout 而不是 AgentPage：因为 AgentPage 只在打开某个 chat 时挂载，
  // 标题更新可能在用户已经切到别的 chat 时才来；layout 一直在，订阅一次就够。
  // 用 ref 把 patchChatTitle 包起来——这样 effect 只跑一次（只依赖空数组）
  // 而 callback 永远拿到最新版本。
  const patchChatTitleRef = useRef(data.patchChatTitle);
  useEffect(() => {
    patchChatTitleRef.current = data.patchChatTitle;
  }, [data.patchChatTitle]);
  const patchChatUpdatedAtRef = useRef(data.patchChatUpdatedAt);
  useEffect(() => {
    patchChatUpdatedAtRef.current = data.patchChatUpdatedAt;
  }, [data.patchChatUpdatedAt]);
  const refreshChatsRef = useRef(data.refreshChats);
  useEffect(() => {
    refreshChatsRef.current = data.refreshChats;
  }, [data.refreshChats]);
  useEffect(() => {
    const bridge = getHostBridge();
    if (!bridge?.onChatTitleUpdated) return;
    const unsubscribe = bridge.onChatTitleUpdated((payload) => {
      patchChatTitleRef.current(payload.chatId, payload.title);
    });
    return unsubscribe;
  }, []);
  // 会话补建通知：Backend 对本地不存在的 chatId 首次发送时会按 URL 里的 id
  // 现场补建（见 router.handleStream），随后广播 `chat-created`。这里刷一次
  // 侧栏把这条会话拉出来——否则会出现"URL 能聊、列表里却查无此会话"。
  useEffect(() => {
    const bridge = getHostBridge();
    if (!bridge?.onChatCreated) return;
    const unsubscribe = bridge.onChatCreated(() => {
      void refreshChatsRef.current();
    });
    return unsubscribe;
  }, []);
  // 消息落库后的活动时间。只改这条会话在内存里的 updatedAt，侧边栏按它重排。
  useEffect(() => {
    const bridge = getHostBridge();
    if (!bridge?.onChatActivity) return;
    const unsubscribe = bridge.onChatActivity((payload) => {
      if (!payload?.chatId || !payload.updatedAt) return;
      patchChatUpdatedAtRef.current(payload.chatId, payload.updatedAt);
    });
    return unsubscribe;
  }, []);
  useEffect(() => {
    const bridge = getHostBridge();
    if (!bridge?.onStoreChanged) return;
    const unsubscribe = bridge.onStoreChanged(() => {
      void refreshChatsRef.current();
    });
    return unsubscribe;
  }, []);
  useEffect(() => {
    const bridge = getHostBridge();
    if (!bridge?.onPackEvent) return;
    return bridge.onPackEvent('schedule:notification', (raw) => {
      void refreshChatsRef.current();
      const payload = raw as {
        jobName?: string;
        status?: string;
        summary?: string | null;
        error?: string | null;
      } | null;
      if (
        payload?.jobName &&
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted'
      ) {
        try {
          new Notification(payload.jobName, {
            body: payload.error ?? payload.summary ?? payload.status ?? '',
          });
        } catch {
          /* Notification constructor may be blocked in headless or embedded contexts */
        }
      }
    });
  }, []);
  useEffect(() => {
    const onImported = () => {
      void refreshChatsRef.current();
    };
    window.addEventListener(PORTABLE_CHATS_CHANGED_EVENT, onImported);
    return () => window.removeEventListener(PORTABLE_CHATS_CHANGED_EVENT, onImported);
  }, []);

  // 空会话不进侧栏：启动时清掉从未发过消息的残骸；离开一段空对话时丢掉它。
  // except / 离开检测都避开当前打开的 chatId，避免和首页首条发送抢跑。
  useEffect(() => {
    if (!hasHostBridge()) return;
    let cancelled = false;
    void pruneEmptyChats(chatId)
      .then((res) => {
        if (cancelled || (res.deletedChatIds?.length ?? 0) === 0) return;
        return refreshChatsRef.current();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // 只在 layout 挂载时扫一次历史空会话。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const prevChatIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const prev = prevChatIdRef.current;
    prevChatIdRef.current = chatId;
    if (!hasHostBridge() || !prev || prev === chatId) return;
    void deleteChatIfEmpty(prev)
      .then((res) => {
        if (res.deleted) return refreshChatsRef.current();
      })
      .catch(() => {});
  }, [chatId]);

  const macChrome = useMacWindowChrome();
  const macFlushRef = useRef<boolean>(macChrome.customTitlebar);
  macFlushRef.current = macChrome.customTitlebar;

  const [sidebarWidth, setSidebarWidth] = useState<number>(readSidebarWidth);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1440,
  );
  useEffect(() => {
    const onWindowResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onWindowResize);
    return () => window.removeEventListener('resize', onWindowResize);
  }, []);
  // 收起状态持久化——刷新/重启后保持用户偏好的布局。收起时渲染一条窄
  // rail（只有展开按钮），而不是把侧边栏整个从树里摘掉。
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((v) => {
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, v ? '0' : '1');
      } catch {
        /* ignore */
      }
      return !v;
    });
  }, []);
  const [isResizing, setIsResizing] = useState(false);
  // We keep the live width in a ref so the mousemove handler always reads
  // the freshest value (the `mouseup` cleanup needs to persist the last
  // width, but it captures `sidebarWidth` from the closure — without a ref
  // it would lag one frame behind on fast drags).
  const sidebarWidthRef = useRef<number>(sidebarWidth);

  useEffect(() => {
    const next = readSidebarWidth();
    setSidebarWidth(next);
    sidebarWidthRef.current = next;
  }, []);

  const rightDockOpenRef = useRef<boolean>(false);
  const effectiveRightWidthRef = useRef<number>(DEFAULT_TERMINAL_WIDTH);
  const sidebarCollapsedRef = useRef<boolean>(sidebarCollapsed);
  sidebarCollapsedRef.current = sidebarCollapsed;

  useEffect(() => {
    if (!isResizing) return;
    const onMove = (e: MouseEvent) => {
      const maxSidebar = computeMaxSidebarWidth({
        viewportWidth: window.innerWidth,
        rightPanelOpen: rightDockOpenRef.current,
        rightPanelWidth: effectiveRightWidthRef.current,
        flushChrome: macFlushRef.current,
      });
      const next = Math.min(
        maxSidebar,
        Math.max(getBrandSidebarMinWidth() ?? MIN_SIDEBAR_WIDTH, e.clientX),
      );
      sidebarWidthRef.current = next;
      setSidebarWidth(next);
    };
    const onUp = () => {
      setIsResizing(false);
      try {
        window.localStorage.setItem(
          SIDEBAR_WIDTH_KEY,
          String(sidebarWidthRef.current),
        );
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [isResizing]);

  const resetWidth = useCallback(() => {
    const next = sidebarWidthFloor();
    setSidebarWidth(next);
    sidebarWidthRef.current = next;
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next));
    } catch {
      /* ignore */
    }
  }, []);

  // ───── Right-side panel (embedded column beside the chat content) ─────
  // 终端与包槽位（PPT、Word、Markdown）共用一条标签。可以同时打开多个，
  // 标签条切换当前看见的那一个。持久化按会话存标签列表；老的单值会迁成一个标签。
  const packChatSlots = getPackChatSlots();

  const resolveTabTarget = useCallback((request: ChatSlotRequest): RightPanelTabTarget | null => {
    const kind = sanitizeRightPanelKind(request.kind);
    if (!kind) return null;
    if (kind === 'terminal') {
      return { kind, contentId: 'terminal', title: t('Terminal') };
    }
    const slot = packChatSlots.find((item) => item.slotId === kind);
    if (!slot) return null;
    const contentId = request.contentId || slot.defaultContentId || kind;
    return {
      kind,
      contentId,
      title: request.title || contentTitle(contentId, t(slot.title)),
    };
  }, [packChatSlots]);

  /**
   * 右侧标签按会话隔离。以前是单个全局值，会话 1 打开预览会连带影响会话 2。
   * 现在存成映射，每个会话独立；老的单值 key 读取时自动迁移到当前会话。
   */
  const readRightPanelMap = useCallback((): RightPanelMap => {
    const isValidKind = (kind: string): boolean =>
      kind === 'terminal' || packChatSlots.some((slot) => slot.slotId === kind);
    const resolveLegacyTab = (value: string): RightPanelTabTarget | null =>
      resolveTabTarget(parseLegacyChatSlotTabId(value));
    try {
      const current = window.localStorage.getItem(RIGHT_PANEL_KEY);
      const map = parseRightPanelMap({
        raw: current ?? window.localStorage.getItem(LEGACY_RIGHT_PANEL_KEY),
        legacyTerminalOpen: window.localStorage.getItem(TERMINAL_OPEN_KEY),
        chatId: chatId ?? null,
        isValidKind,
        resolveLegacyTab,
      });
      if (current === null && Object.keys(map).length > 0) {
        window.localStorage.setItem(RIGHT_PANEL_KEY, serializeRightPanelMap(map));
      }
      return map;
    } catch {
      return {};
    }
  }, [chatId, packChatSlots, resolveTabTarget]);

  const [rightPanelMap, setRightPanelMap] = useState<RightPanelMap>(() =>
    readRightPanelMap(),
  );
  const [stagedTabsByChatId, setStagedTabsByChatId] = useState<
    Record<string, RightPanelTabRecord>
  >({});
  const stagedTabRef = useRef<RightPanelTabRecord | null>(null);

  // 切换会话时重新读取映射（迁移老 key / 多窗口写入）。
  useEffect(() => {
    setRightPanelMap(readRightPanelMap());
  }, [readRightPanelMap]);

  const panelEntry: RightPanelTabs | null = chatId ? rightPanelMap[chatId] ?? null : null;
  const stagedTab: RightPanelTabRecord | null = chatId ? stagedTabsByChatId[chatId] ?? null : null;
  stagedTabRef.current = stagedTab;
  const panelOpen = panelEntry !== null && panelEntry.collapsed !== true;
  const activePanelTab = panelOpen
    ? panelEntry.tabs.find((tab) => tab.id === panelEntry.activeTabId) ?? null
    : null;
  const hiddenActiveTab = !panelOpen
    ? (panelEntry?.tabs.find((tab) => tab.id === panelEntry.activeTabId)
        ?? panelEntry?.tabs[0]
        ?? stagedTab)
    : null;
  const hiddenPanelCount = !panelOpen
    ? (panelEntry && panelEntry.tabs.length > 0 ? panelEntry.tabs.length : stagedTab ? 1 : 0)
    : 0;
  const hiddenPanelTitle = hiddenActiveTab?.title ?? null;
  const rightPanel: RightPanelState = activePanelTab?.kind ?? null;
  const openPanelIds = panelOpen
    ? [...new Set(panelEntry.tabs.map((tab) => tab.kind))]
    : [];
  // 自动展开 / 手动切换回调是挂载时注册的，直接读 state 会拿到过期闭包。
  const panelEntryRef = useRef<RightPanelTabs | null>(panelEntry);

  const persistRightPanelMap = useCallback((map: RightPanelMap) => {
    try {
      window.localStorage.setItem(RIGHT_PANEL_KEY, serializeRightPanelMap(map));
    } catch {
      /* ignore */
    }
  }, []);

  const applyPanelEntry = useCallback(
    (next: RightPanelTabs | null) => {
      if (!chatId) return;
      panelEntryRef.current = next;
      setRightPanelMap((prev) => {
        const map = { ...prev };
        if (next === null) delete map[chatId];
        else map[chatId] = next;
        persistRightPanelMap(map);
        return map;
      });
    },
    [chatId, persistRightPanelMap],
  );

  useEffect(() => {
    panelEntryRef.current = panelEntry;
  }, [panelEntry]);

  const closePanelTab = useCallback(
    (tabId: string) => {
      const current = panelEntryRef.current;
      if (!current) return;
      const tab = current.tabs.find((item) => item.id === tabId);
      if (!tab) return;
      const slot = packChatSlots.find((item) => item.slotId === tab.kind);
      if (chatId && slot?.onContentClosed) {
        slot.onContentClosed({ chatId, contentId: tab.contentId });
      }
      applyPanelEntry(closeRightPanelTab(current, tabId));
    },
    [applyPanelEntry, chatId, packChatSlots],
  );

  const activatePanelTab = useCallback(
    (tabId: string) => {
      const current = panelEntryRef.current;
      if (!current || !current.tabs.some((tab) => tab.id === tabId)) return;
      setInspectedTask(null);
      if (current.activeTabId === tabId) return;
      applyPanelEntry({ tabs: current.tabs, activeTabId: tabId });
    },
    [applyPanelEntry],
  );

  const tabForRequest = useCallback((request: ChatSlotRequest): RightPanelTabRecord | null => {
    const target = resolveTabTarget(request);
    return target ? createRightPanelTab(target) : null;
  }, [resolveTabTarget]);

  const openPanelTab = useCallback(
    (request: ChatSlotRequest) => {
      const tab = tabForRequest(request);
      if (!tab) return;
      setInspectedTask(null);
      applyPanelEntry(openRightPanelTab(panelEntryRef.current, tab));
    },
    [applyPanelEntry, tabForRequest],
  );

  const openPanelKind = useCallback((kind: string) => {
    if (kind === 'terminal') {
      openPanelTab({ kind });
      return;
    }
    const slot = packChatSlots.find((item) => item.slotId === kind);
    if (!slot) return;
    const contentId = slot.multiple ? slot.createContentId?.() : undefined;
    if (slot.multiple && !contentId) return;
    openPanelTab({ kind, contentId });
  }, [openPanelTab, packChatSlots]);

  const expandRightSide = useCallback(() => {
    const current = panelEntryRef.current;
    if (current && current.tabs.length > 0) {
      setInspectedTask(null);
      applyPanelEntry(expandRightPanel(current));
      return;
    }
    if (stagedTabRef.current) {
      setInspectedTask(null);
      applyPanelEntry(openRightPanelTab(null, stagedTabRef.current));
      return;
    }
    const first = packChatSlots[0]?.slotId ?? sanitizeRightPanelKind('terminal');
    if (!first) return;
    setInspectedTask(null);
    openPanelKind(first);
  }, [applyPanelEntry, openPanelKind, packChatSlots]);

  const collapseRightSide = useCallback(() => {
    const current = panelEntryRef.current;
    if (!current || current.tabs.length === 0) return;
    setInspectedTask(null);
    applyPanelEntry(collapseRightPanel(current));
  }, [applyPanelEntry]);

  /** 快捷键：没开就追加并显示，已开但不是当前就切过去，当前这个就关掉。整栏收着时改为打开。 */
  const toggleRightPanel = useCallback(
    (kind: string) => {
      const sanitized = sanitizeRightPanelKind(kind);
      if (!sanitized) return;
      const current = panelEntryRef.current;
      const active = current?.tabs.find((tab) => tab.id === current.activeTabId);
      const matching = active?.kind === sanitized
        ? active
        : [...(current?.tabs ?? [])].reverse().find((tab) => tab.kind === sanitized);
      const requested = matching ?? tabForRequest({
        kind: sanitized,
        contentId: packChatSlots.find((slot) => slot.slotId === sanitized)?.multiple
          ? packChatSlots.find((slot) => slot.slotId === sanitized)?.createContentId?.()
          : undefined,
      });
      if (!requested) return;
      const next = toggleRightPanelEntry(current, requested);
      if (next !== null) setInspectedTask(null);
      applyPanelEntry(next);
    },
    [applyPanelEntry, packChatSlots, tabForRequest],
  );

  // Cmd+T from the app menu — wired in src/main.ts:createMenu (sends
  // `menu:open-terminal`). The terminal is a toggleable panel beside the chat,
  // so this flips the layout state owned by AgentLayout.
  useEffect(() => {
    if (!hostToolChrome('terminal')) return;
    const bridge = getHostBridge();
    if (!bridge?.onMenuOpenTerminal) return;
    bridge.onMenuOpenTerminal(() => {
      toggleRightPanel('terminal');
    });
    return () => {
      bridge.offMenuOpenTerminal?.();
    };
  }, [toggleRightPanel]);

  // dock 里当前显示的任务（null = 显示终端）。recentTask 在切回终端后仍
  // 保留，终端头部的「后台任务」按钮据此切回来——任务的挑选入口只有一个，
  // 就是 chat 头部的后台任务弹层。
  const [inspectedTask, setInspectedTask] = useState<InspectedTask | null>(null);
  const [recentTask, setRecentTask] = useState<InspectedTask | null>(null);
  const [terminalWidth, setTerminalWidth] = useState<number>(
    DEFAULT_TERMINAL_WIDTH,
  );
  const [isTerminalResizing, setIsTerminalResizing] = useState(false);
  const terminalWidthRef = useRef<number>(DEFAULT_TERMINAL_WIDTH);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(TERMINAL_WIDTH_KEY);
      if (saved) {
        const n = parseInt(saved, 10);
        if (
          !Number.isNaN(n) &&
          n >= MIN_TERMINAL_WIDTH &&
          n <= MAX_TERMINAL_WIDTH
        ) {
          setTerminalWidth(n);
          terminalWidthRef.current = n;
        }
      }
    } catch {
      /* ignore */
    }
  }, []);

  const inspectTask = useCallback((task: InspectedTask) => {
    setInspectedTask(task);
    setRecentTask(task);
  }, []);

  const showRecentTask = useCallback(() => {
    setInspectedTask(recentTask);
  }, [recentTask]);

  const closeTaskProcess = useCallback(() => {
    setInspectedTask(null);
  }, []);

  const showTerminalFromTask = useCallback(() => {
    if (!hostToolChrome('terminal')) return;
    setInspectedTask(null);
    const tab = tabForRequest({ kind: 'terminal' });
    if (tab) applyPanelEntry(openRightPanelTab(panelEntryRef.current, tab));
  }, [applyPanelEntry, tabForRequest]);

  // 包槽位的自动展开（如文档包：后端在本轮产出新稿时广播）。
  // 栏位空着时打开并显示；已经有别的标签时只追加，不抢走当前标签。
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    for (const slot of packChatSlots) {
      const cleanup = slot.setupAutoReveal?.({
        reveal: (target = {}) => {
          const tab = tabForRequest({ kind: slot.slotId, ...target });
          if (!tab) return;
          const next = revealRightPanelTab(panelEntryRef.current, tab);
          if (next === panelEntryRef.current) return;
          if (panelEntryRef.current === null) setInspectedTask(null);
          applyPanelEntry(next);
        },
        getCurrentChatId: () => chatId ?? null,
      });
      if (cleanup) cleanups.push(cleanup);
    }
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [chatId, applyPanelEntry, tabForRequest]);

  // 交付文件点击要打开对应栏位。菜单按钮不在文档里时也能切过去。
  useEffect(() => subscribeChatSlotRequests(openPanelTab), [openPanelTab]);

  // 本会话活跃回合新产出主交付物时，自动展开右侧预览（若用户曾主动收起则保持收起并点亮角标）。
  useEffect(() => subscribeChatSlotReveals((request) => {
    const tab = tabForRequest(request);
    if (!tab || tab.kind === 'terminal') return;
    const current = panelEntryRef.current;
    const next = revealDeliverableRightPanelTab(current, tab);
    if (next === current) return;
    if (!next.collapsed && current === null) setInspectedTask(null);
    applyPanelEntry(next);
  }), [applyPanelEntry, tabForRequest]);

  // 对话滚动或新产物换右侧正在看的文件。关着的栏不弹出，终端不被抢走。
  useEffect(() => subscribeChatSlotFollows((request) => {
    const tab = tabForRequest(request);
    if (!tab || tab.kind === 'terminal') return;
    const current = panelEntryRef.current;
    if (current === null) {
      if (chatId) {
        setStagedTabsByChatId((prev) => {
          const existing = prev[chatId];
          if (
            existing
            && existing.kind === tab.kind
            && existing.contentId === tab.contentId
            && existing.title === tab.title
          ) {
            return prev;
          }
          return { ...prev, [chatId]: tab };
        });
      }
      return;
    }
    const next = followRightPanelTab(current, tab);
    if (!next || next === current) return;
    applyPanelEntry(next);
  }), [applyPanelEntry, chatId, tabForRequest]);

  // Same drag ergonomics as the sidebar handle, mirrored: the terminal's
  // right edge is pinned to the window's right padding (p-1.5 = 6px), so the
  // width is the distance from the cursor to that edge.
  useEffect(() => {
    if (!isTerminalResizing) return;
    const onMove = (e: MouseEvent) => {
      const maxRight = computeMaxRightPanelWidth({
        viewportWidth: window.innerWidth,
        sidebarWidth: sidebarWidthRef.current,
        sidebarCollapsed: sidebarCollapsedRef.current,
        flushChrome: macFlushRef.current,
      });
      const rightEdgeOffset = macFlushRef.current ? 0 : 6;
      const next = Math.min(
        maxRight,
        Math.max(MIN_TERMINAL_WIDTH, window.innerWidth - rightEdgeOffset - e.clientX),
      );
      terminalWidthRef.current = next;
      setTerminalWidth(next);
    };
    const onUp = () => {
      setIsTerminalResizing(false);
      try {
        window.localStorage.setItem(
          TERMINAL_WIDTH_KEY,
          String(terminalWidthRef.current),
        );
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [isTerminalResizing]);

  const resetTerminalWidth = useCallback(() => {
    setTerminalWidth(DEFAULT_TERMINAL_WIDTH);
    terminalWidthRef.current = DEFAULT_TERMINAL_WIDTH;
    try {
      window.localStorage.setItem(
        TERMINAL_WIDTH_KEY,
        String(DEFAULT_TERMINAL_WIDTH),
      );
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    trackBehavior('app_open', { path: window.location.hash || '#/' });
  }, []);

  const [safeModeActive, setSafeModeActive] = useState<boolean>(() => isSafeRecoveryMode());
  const [activeApp, setActiveApp] = useState<ActiveApplicationState | null>(null);

  useEffect(() => {
    const syncSafe = () => setSafeModeActive(isSafeRecoveryMode());
    window.addEventListener('hashchange', syncSafe);
    window.addEventListener('popstate', syncSafe);
    return () => {
      window.removeEventListener('hashchange', syncSafe);
      window.removeEventListener('popstate', syncSafe);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchActiveApplication(safeModeActive).then((app) => {
      if (!cancelled) setActiveApp(app);
    });
    return () => {
      cancelled = true;
    };
  }, [safeModeActive]);

  const hiddenNavItems: readonly HiddenNavItem[] = safeModeActive
    ? []
    : (activeApp?.hiddenNavItems ?? []);

  const hiddenSet = useMemo(() => new Set(hiddenNavItems), [hiddenNavItems]);
  const pluginsAvailable =
    (!hiddenSet.has('agents') && settingsChrome('agents')) ||
    (!hiddenSet.has('skills') && settingsChrome('skills')) ||
    (!hiddenSet.has('mcp') && settingsChrome('mcp')) ||
    (!(hiddenSet.has('agents') && hiddenSet.has('skills') && hiddenSet.has('mcp')) &&
      settingsChrome('web-search'));
  const onSettingsPage = location.pathname === '/settings';
  const release = useAppRelease();
  const lastChatLocationRef = useRef<string>('/agent');
  useEffect(() => {
    if (location.pathname !== '/settings') {
      lastChatLocationRef.current = `${location.pathname}${location.search}`;
    }
  }, [location.pathname, location.search]);

  const exitSettings = useCallback(() => {
    navigate(lastChatLocationRef.current || '/agent');
  }, [navigate]);

  const settingsEntries = useMemo(
    () =>
      onSettingsPage
        ? buildSettingsNavEntries({
            hiddenNavItems,
            releaseVersion: release.version,
          })
        : [],
    [onSettingsPage, hiddenNavItems, release.version],
  );
  const resolvedSettings = useMemo(
    () =>
      onSettingsPage
        ? resolveSettingsRoute(
            new URLSearchParams(location.search),
            settingsEntries.map((item) => item.id),
          )
        : { tabId: 'general', anchorId: null },
    [onSettingsPage, location.search, settingsEntries],
  );
  const handleSelectSettingsTab = useCallback(
    (tabId: string) => {
      navigate(`/settings?tab=${encodeURIComponent(tabId)}`);
    },
    [navigate],
  );

  const settingsSection = useMemo(
    () => new URLSearchParams(location.search).get('section'),
    [location.search],
  );
  const settingsTab = useMemo(
    () => new URLSearchParams(location.search).get('tab'),
    [location.search],
  );
  const onPluginsSettings =
    pluginsAvailable &&
    onSettingsPage &&
    (settingsSection === 'plugins' ||
      settingsSection === 'agents' ||
      settingsSection === 'skills' ||
      settingsSection === 'mcp' ||
      settingsSection === 'web-search' ||
      settingsTab === 'plugins' ||
      settingsTab === 'agents' ||
      settingsTab === 'skills' ||
      settingsTab === 'mcp' ||
      settingsTab === 'web-search');
  const onGeneralSettings = onSettingsPage && !onPluginsSettings;
  const onNewChatHome = !chatId && !onSettingsPage;

  // 收起侧边栏或处在设置页时 AgentSidebar 未挂载，由外层补接菜单 Cmd+N。
  useEffect(() => {
    if (!sidebarCollapsed && !onSettingsPage) return;
    const bridge = getHostBridge();
    if (!bridge?.onMenuNewChat) return;
    bridge.onMenuNewChat(() => {
      navigate('/agent');
    });
    return () => {
      bridge.offMenuNewChat?.();
    };
  }, [sidebarCollapsed, onSettingsPage, navigate]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'o') {
        event.preventDefault();
        navigate('/agent');
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === ',') {
        if (!hasGeneralSettingsChrome() && !pluginsAvailable) return;
        event.preventDefault();
        if (onSettingsPage) {
          exitSettings();
        } else {
          navigate('/settings');
        }
        return;
      }
      if (onSettingsPage && event.key === 'Escape' && !event.defaultPrevented) {
        const active = document.activeElement as HTMLElement | null;
        const tag = active?.tagName?.toLowerCase();
        if (
          tag === 'input' ||
          tag === 'textarea' ||
          tag === 'select' ||
          active?.isContentEditable ||
          active?.closest('[role="dialog"], [role="menu"], [role="listbox"]')
        ) {
          return;
        }
        event.preventDefault();
        exitSettings();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [navigate, onSettingsPage, exitSettings, pluginsAvailable]);

  const rightDockOpen = !onSettingsPage && (panelOpen || inspectedTask !== null);
  const effectiveTerminalWidth = clampRightPanelWidthForViewport({
    desiredWidth: terminalWidth,
    viewportWidth,
    sidebarWidth,
    sidebarCollapsed,
    flushChrome: macChrome.customTitlebar,
  });
  rightDockOpenRef.current = rightDockOpen;
  effectiveRightWidthRef.current = effectiveTerminalWidth;
  const layoutRootRef = useRef<HTMLDivElement>(null);
  useSelectionScopeIsolation(layoutRootRef);

  const packTopBanners = getPackTopBanners();
  const hasTopBanner = safeModeActive || packTopBanners.length > 0;
  const sidebarSplitterClass = macChrome.customTitlebar
    ? 'relative z-20 -mx-[3px] w-[6px] flex-shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-agent-accent/25'
    : 'w-1 flex-shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-agent-border/60';

  const macCollapsedToolbar =
    macChrome.customTitlebar && sidebarCollapsed && !onSettingsPage ? (
      <div
        data-testid="mac-collapsed-sidebar-toolbar"
        className="flex shrink-0 items-center gap-0.5 pr-1"
      >
        <button
          type="button"
          onClick={toggleSidebarCollapsed}
          className="flex h-7 w-7 items-center justify-center rounded-full text-agent-muted-foreground transition-colors duration-200 hover:bg-agent-foreground/5 hover:text-agent-foreground"
          title={t('Expand sidebar')}
          aria-label={t('Expand sidebar')}
        >
          <LuPanelLeftOpen className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          data-testid="sidebar-rail-new-chat"
          onClick={() => navigate('/agent')}
          className={[
            'flex h-7 w-7 items-center justify-center rounded-full transition-colors duration-200',
            onNewChatHome
              ? 'bg-agent-foreground/10 text-agent-foreground'
              : 'text-agent-foreground/85 hover:bg-agent-foreground/5 hover:text-agent-foreground',
          ].join(' ')}
          title={t('Start a new chat')}
          aria-label={t('Start a new chat')}
        >
          <LuSquarePen className="h-3.5 w-3.5" />
        </button>
        {pluginsAvailable && (
          <button
            type="button"
            data-testid="sidebar-rail-plugins"
            onClick={() => navigate('/settings?section=plugins')}
            className={[
              'flex h-7 w-7 items-center justify-center rounded-full transition-colors duration-200',
              onPluginsSettings
                ? 'bg-agent-foreground/10 text-agent-foreground'
                : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
            ].join(' ')}
            title={t('Experts · Skills · Connectors')}
            aria-label={t('Experts · Skills · Connectors')}
          >
            <LuBlocks className="h-3.5 w-3.5" />
          </button>
        )}
        {hasGeneralSettingsChrome() && (
          <button
            type="button"
            data-testid="sidebar-rail-settings"
            onClick={() => navigate('/settings')}
            className={[
              'flex h-7 w-7 items-center justify-center rounded-full transition-colors duration-200',
              onGeneralSettings
                ? 'bg-agent-foreground/10 text-agent-foreground'
                : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
            ].join(' ')}
            title={t('Settings')}
            aria-label={t('Settings')}
          >
            <LuSettings className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    ) : null;

  return (
    <div
      ref={layoutRootRef}
      className={`relative flex h-full w-full ${
        macChrome.customTitlebar ? 'bg-agent-canvas' : 'bg-agent-muted/30'
      }`}
    >
      <WindowsCaptionControls />
      {onSettingsPage ? (
        <>
          <div
            className="hidden h-full flex-shrink-0 select-none sm:block"
            style={{ width: Math.max(sidebarWidth, sidebarWidthFloor()) }}
          >
            <SettingsSidebar
              entries={settingsEntries}
              activeTabId={resolvedSettings.tabId}
              onSelectTab={handleSelectSettingsTab}
              onBack={exitSettings}
            />
          </div>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('Resize sidebar')}
            onMouseDown={() => setIsResizing(true)}
            onDoubleClick={resetWidth}
            className={`hidden sm:block ${sidebarSplitterClass}`}
            title={t('Drag to resize the sidebar (double-click to reset)')}
          />
        </>
      ) : sidebarCollapsed ? (
        macChrome.customTitlebar ? null : (
          // 收起态：窄 rail 提供展开、新对话、插件与底部设置快捷入口。
          <div className="flex h-full w-10 flex-shrink-0 select-none flex-col items-center border-r border-agent-border/60 bg-agent-muted/70 backdrop-blur-md">
            <div className="flex h-11 w-full items-center justify-center">
              <button
                type="button"
                onClick={toggleSidebarCollapsed}
                className="flex h-7 w-7 items-center justify-center rounded-full text-agent-muted-foreground transition-colors duration-200 hover:bg-agent-foreground/5 hover:text-agent-foreground"
                title={t('Expand sidebar')}
                aria-label={t('Expand sidebar')}
              >
                <LuPanelLeftOpen className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="flex flex-col items-center gap-0.5 pb-1">
              <button
                type="button"
                data-testid="sidebar-rail-new-chat"
                onClick={() => navigate('/agent')}
                className={[
                  'flex h-7 w-7 items-center justify-center rounded-full transition-colors duration-200',
                  onNewChatHome
                    ? 'bg-agent-foreground/10 text-agent-foreground'
                    : 'text-agent-foreground/85 hover:bg-agent-foreground/5 hover:text-agent-foreground',
                ].join(' ')}
                title={t('Start a new chat')}
                aria-label={t('Start a new chat')}
              >
                <LuSquarePen className="h-3.5 w-3.5" />
              </button>
              {pluginsAvailable && (
                <button
                  type="button"
                  data-testid="sidebar-rail-plugins"
                  onClick={() => navigate('/settings?section=plugins')}
                  className={[
                    'flex h-7 w-7 items-center justify-center rounded-full transition-colors duration-200',
                    onPluginsSettings
                      ? 'bg-agent-foreground/10 text-agent-foreground'
                      : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
                  ].join(' ')}
                  title={t('Experts · Skills · Connectors')}
                  aria-label={t('Experts · Skills · Connectors')}
                >
                  <LuBlocks className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {hasGeneralSettingsChrome() && (
              <div className="mt-auto flex w-full flex-col items-center border-t border-agent-border/40 py-1.5">
                <button
                  type="button"
                  data-testid="sidebar-rail-settings"
                  onClick={() => navigate('/settings')}
                  className={[
                    'flex h-7 w-7 items-center justify-center rounded-full transition-colors duration-200',
                    onGeneralSettings
                      ? 'bg-agent-foreground/10 text-agent-foreground'
                      : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
                  ].join(' ')}
                  title={t('Settings')}
                  aria-label={t('Settings')}
                >
                  <LuSettings className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>
        )
      ) : (
        <>
          <div className="h-full flex-shrink-0" style={{ width: sidebarWidth }}>
            <AgentSidebar
              data={data}
              rightPanel={rightPanel}
              onToggleRightPanel={toggleRightPanel}
              onCollapse={toggleSidebarCollapsed}
              hiddenNavItems={hiddenNavItems}
            />
          </div>
          {/* Drag handle — 1px wide, 4px hit area via padding (zero-gap overlay on macOS). */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('Resize sidebar')}
            onMouseDown={() => setIsResizing(true)}
            onDoubleClick={resetWidth}
            className={sidebarSplitterClass}
            title={t('Drag to resize the sidebar (double-click to reset)')}
          />
        </>
      )}
      <div className={`h-full min-w-0 flex-1 ${macChrome.customTitlebar ? '' : 'p-1.5'}`}>
        <MacCollapsedToolbarProvider
          toolbar={hasTopBanner ? null : macCollapsedToolbar}
          mainColumnTouchesTopRight={!rightDockOpen && !hasTopBanner}
          rightDockHasTabBar={Boolean(panelOpen && panelEntry)}
        >
          <div className="flex h-full w-full">
            <div
              className={`chat-panel-container flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-agent-canvas sm:min-w-[320px] ${
                macChrome.customTitlebar ? '' : 'rounded-agent-lg shadow-sm'
              }`}
            >
              {hasTopBanner && macChrome.customTitlebar && (
                <div
                  data-tauri-drag-region="deep"
                  style={{
                    minHeight: `${macChrome.titlebarHeightPx}px`,
                    paddingLeft:
                      macCollapsedToolbar && macChrome.enabled && !macChrome.fullscreen
                        ? `${macChrome.trafficLightClearancePx}px`
                        : undefined,
                    paddingRight:
                      !rightDockOpen && macChrome.windowsControlsClearancePx > 0
                        ? `${macChrome.windowsControlsClearancePx}px`
                        : undefined,
                  }}
                  className="flex w-full shrink-0 select-none items-center px-2.5"
                >
                  {macCollapsedToolbar}
                </div>
              )}
              {safeModeActive && (
                <SafeRecoveryBanner
                  onResetComplete={() => {
                    setSafeModeActive(false);
                    void fetchActiveApplication(false).then(setActiveApp);
                  }}
                />
              )}
              {packTopBanners.map((BannerComponent, idx) => (
                <BannerComponent key={idx} />
              ))}
              <div className="min-h-0 flex-1 overflow-hidden">
                <Outlet
                  context={{
                    ...data,
                    registerChatMessageSender,
                    sendChatMessage,
                    inspectTask,
                    chatSlots: packChatSlots,
                    rightPanel,
                    openPanelIds,
                    hiddenPanelCount,
                    hiddenPanelTitle,
                    onOpenRightPanel: expandRightSide,
                    hiddenNavItems,
                    onExitSettings: exitSettings,
                  } satisfies AgentOutletContext}
                />
              </div>
              {settingsChrome('insights') && <InsightsConsentBanner />}
            </div>
            {rightDockOpen && (
              <>
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t('Resize right panel')}
                  onMouseDown={() => setIsTerminalResizing(true)}
                  onDoubleClick={resetTerminalWidth}
                  className={sidebarSplitterClass}
                  title={t('Drag to resize the right panel (double-click to reset)')}
                />
                <div
                  className={`flex h-full flex-shrink-0 flex-col overflow-hidden bg-agent-canvas ${
                    macChrome.customTitlebar
                      ? 'border-l border-agent-border/60'
                      : 'rounded-agent-lg shadow-sm'
                  }`}
                  style={{ width: effectiveTerminalWidth }}
                  data-testid={inspectedTask ? 'task-process-dock' : 'terminal-panel'}
                >
                  {panelOpen && panelEntry && (
                    <RightPanelTabBar
                      tabs={panelEntry.tabs}
                      activeTabId={panelEntry.activeTabId}
                      slots={packChatSlots}
                      showTerminal={hostToolChrome('terminal')}
                      onActivate={activatePanelTab}
                      onClose={closePanelTab}
                      onOpen={openPanelKind}
                      onCollapse={collapseRightSide}
                    />
                  )}
                  <div className="relative min-h-0 flex-1" data-selection-scope="right-panel">
                    {inspectedTask ? (
                      <TaskProcessPanel
                        inspected={inspectedTask}
                        onClose={closeTaskProcess}
                        onShowTerminal={
                          hostToolChrome('terminal') ? showTerminalFromTask : undefined
                        }
                      />
                    ) : (
                      panelEntry?.tabs.map((tab) => {
                        const visible = tab.id === panelEntry.activeTabId;
                        const slot = packChatSlots.find((item) => item.slotId === tab.kind);
                        const keepMounted = tab.kind === 'terminal' || slot?.keepMounted === true;
                        if (!shouldMountRightPanelTab(
                          tab.id,
                          panelEntry.activeTabId,
                          keepMounted,
                        )) return null;
                        return (
                          <div key={tab.id} className={visible ? 'h-full' : 'hidden'}>
                            {tab.kind === 'terminal' ? (
                              <TerminalPanel
                                onClose={() => closePanelTab(tab.id)}
                                onShowTaskProcess={recentTask ? showRecentTask : undefined}
                                taskProcessTitle={recentTask?.title}
                              />
                            ) : (
                              (() => {
                                if (!slot) return null;
                                const SlotPanel = slot.Component;
                                return (
                                  <SlotPanel
                                    chatId={chatId ?? ''}
                                    tabId={tab.id}
                                    contentId={tab.contentId === tab.kind ? undefined : tab.contentId}
                                    onTitleChange={(title) => {
                                      const current = panelEntryRef.current;
                                      if (!current || !title) return;
                                      const existing = current.tabs.find((item) => item.id === tab.id);
                                      if (!existing || existing.title === title) return;
                                      const tabs = current.tabs.map((item) =>
                                        item.id === tab.id ? { ...item, title } : item);
                                      applyPanelEntry({ ...current, tabs });
                                    }}
                                    onClose={() => closePanelTab(tab.id)}
                                    onSubmitToChat={sendChatMessage}
                                  />
                                );
                              })()
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        </MacCollapsedToolbarProvider>
      </div>
    </div>
  );
}

export function AgentLayout() {
  return (
    <MacWindowChromeProvider>
      <ApprovalPromptProvider>
        <AskUserPromptProvider>
          <AgentLayoutContent />
        </AskUserPromptProvider>
      </ApprovalPromptProvider>
    </MacWindowChromeProvider>
  );
}

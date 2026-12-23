import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useOutletContext, useParams, useSearchParams } from "react-router-dom";
import { useChatStream, type SteerOutcome } from "@steerable/agent-ui";
import type { ChatMessage, SSEEvent } from "@steerable/agent-protocol";
import { getHostBridge, hasHostBridge } from "@/lib/host-bridge";
import { useMacWindowChrome } from "@/lib/mac-window-chrome";
import { trackBehavior } from "@/lib/insights";
import {
  createHostChatTransport,
  regenerateChatMessage,
} from "@/lib/chat-transport";
import { ChatHeader } from "@/components/ChatHeader";
import { EmptyChatHero } from "@/components/chat/EmptyChatHero";
import type { RetryState } from "@/components/chat/RetryStatus";
import type { FailureAction } from "@/components/chat/turn-failure";
import { ContextUsagePill } from "@/components/chat/ContextUsagePill";
import { LocalChatPanel } from "@/components/chat/LocalChatPanel";
import { ModelPicker } from "@/components/chat/ModelPicker";
import {
  ChatInput,
  type ChatInputHandle,
  type ChatMode,
  type MentionReference,
} from "@/components/chat/ChatInput";
import {
  persistExecPolicy,
  readStoredExecPolicy,
  type ExecPolicy,
} from "@/lib/exec-policy";
import { clearChatDraft, getChatDraft, setChatDraft } from "@/lib/chat-draft-store";
import { clampWebChatMode, hostToolChrome, settingsChrome } from "@/lib/host-tools";
import type { ExecutedAction } from "@/components/chat/ExecutedActionsCard";
import { inspectTaskTitle, type InspectTaskInput } from "@/components/chat/executed-actions-model";
import type { ChildInfo } from "@/components/chat/OrchestrationChildrenCard";
import {
  applyChildEvent,
  extractPersistedOrchestrationChildren,
  foldOrchestrationChildEvents,
  mergeSessionChildren,
} from "@/components/chat/orchestration-children-model";
import { parseTurnBlocks, type TurnBlock } from "@/components/chat/turn-timeline";
import {
  parseLlmSpeedPayload,
  type LlmSpeedSnapshot,
} from "@/components/chat/process-status";
import { parseTurnFiles, type TurnFile } from "@/components/chat/turn-files";
import { parseTurnUsage, type TurnUsage } from "@/components/chat/turn-usage";
import { readPersistedDurationMs } from "@/components/chat/elapsed";
import {
  extractLatestSuggestedReplies,
  type SuggestedRepliesState,
} from "@/components/chat/suggested-replies-model";
import { useChatTasks } from "@/components/chat/useChatTasks";
import { useGoalAndLoops } from "@/components/chat/useGoalAndLoops";
import { GoalLoopStatusBar } from "@/components/chat/GoalLoopStatusBar";
import { HomeOnboardingCard } from "@/components/chat/HomeOnboardingCard";
import { HomeFooterSlot } from "@/components/chat/HomeFooterSlot";
import { LlmOnboardingCard } from "@/components/chat/LlmOnboardingCard";
import { LocalLlmSettingsModal } from "@/components/LocalLlmSettingsModal";
import {
  isLlmCredentialMissing,
  useLlmCredentialStatus,
} from "@/hooks/useLlmCredentialStatus";
import { useChatModelSelection } from "@/hooks/useChatModelSelection";
import {
  ChatProjectBadge,
  pickOrCreateProjectFromDirectory,
  ProjectPickerButton,
} from "@/components/chat/ChatProjectBadge";
import { ProjectTrustBanner } from "@/components/chat/ProjectTrustBanner";
import { notifyActiveLlmConnection } from "@/lib/active-llm-connection";
import {
  compactChat,
  getChatContextStatus,
  getChatLiveStream,
  getChatProjectContext,
  proposeMemoryRefinement,
  updateChatProject,
  type ChatLiveStream,
  type LocalChatMessage,
  type SavedMemoryNotice,
} from "@/lib/local-api";
import { MemorySaveNoticeBar } from "@/components/chat/MemorySaveNoticeBar";
import {
  dismissPlanMessage,
  parseMemorySlashCommand,
  parseModeSlashCommand,
  PlanActionContext,
  readChatModeForSession,
  resolveActionablePlan,
  writeChatModeForSession,
} from "@/lib/chat-mode-store";
import { useProjects } from "@/hooks/useProjects";
import type { AgentOutletContext } from "@/layouts/AgentLayout";
import {
  setPendingFirstMessage,
  takePendingFirstMessage,
} from "@/lib/pending-first-message";
import { readOrchestrationSetting } from "@/lib/orchestration-settings";
import { pickDefaultAgentId } from "@/brand";
import { HomeStarterGrid } from "@/components/chat/HomeStarterGrid";
import { refreshSlashSources } from "@/lib/slash-sources";
import { t } from "@/i18n";
import {
  appendAttachmentRefs,
  collectImageAttachments,
  formatAttachmentFailures,
  saveChatAttachments,
  type AttachmentFile,
} from "@/lib/attachments";

/**
 * `GET /api/v2/chats/:id/messages` returns rows in `createdAt DESC` (latest
 * first) — the endpoint's own docstring spells it out: tie-breakers are
 * arranged so that when the frontend reverses to ASC, user appears before
 * assistant within the same timestamp. The cloud frontend reverses; this
 * SPA used to forward DESC straight to the chat view, producing a visibly
 * upside-down conversation (newest at the top, oldest near the input).
 *
 * Always go through this helper before handing messages to `useChatStream`
 * — both initial hydration and the header's refresh action. New streaming
 * messages are appended by `useChatStream` itself, so they land at the end
 * (= bottom) without further work.
 */
function chronological(messages: ChatMessage[] | undefined): ChatMessage[] {
  if (!messages || messages.length === 0) return [];
  return [...messages].reverse();
}

type LlmModalOpenMode = "closed" | "manual" | "onboarding" | "intercept";

function createCredentialSetupCancelledError(): Error & { code: string } {
  const err = new Error("Credential setup cancelled") as Error & { code: string };
  err.code = "CREDENTIAL_SETUP_CANCELLED";
  return err;
}

function renderLlmModalNotice(mode: LlmModalOpenMode, stillMissing: boolean) {
  if (stillMissing) {
    return (
      <div
        role="alert"
        data-testid="llm-intercept-notice"
        className="rounded-agent-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
      >
        {t(
          "No API key is configured yet. Paste a key below and click Save, or switch Provider to Ollama (Local).",
        )}
      </div>
    );
  }
  if (mode === "onboarding") {
    return (
      <div
        data-testid="llm-onboarding-notice"
        className="rounded-agent-md border border-agent-border bg-agent-muted/40 px-3 py-2 text-xs text-agent-foreground"
      >
        {t("Paste your model API key and click Save, or choose local Ollama to chat without a key. Your key stays on this device.")}
      </div>
    );
  }
  if (mode === "intercept") {
    return (
      <div
        data-testid="llm-intercept-notice"
        className="rounded-agent-md border border-agent-border bg-agent-muted/40 px-3 py-2 text-xs text-agent-foreground"
      >
        {t(
          "Save a model API key below (or switch Provider to local Ollama) — your message will be sent automatically.",
        )}
      </div>
    );
  }
  return undefined;
}

function buildMemorySettingsUrl(target?: {
  scope?: "user" | "workspace" | "tenant";
  scopeId?: string;
}): string {
  const params = new URLSearchParams({ tab: "memory" });
  if (target?.scope) {
    params.set("scope", target.scope);
  }
  if (
    target?.scope === "workspace" &&
    target.scopeId &&
    target.scopeId !== "default"
  ) {
    params.set("workspaceId", target.scopeId);
  }
  return `/settings?${params.toString()}`;
}

function mergeSavedMemoriesJson(
  rawJson: string | null | undefined,
  incoming: SavedMemoryNotice[],
): string {
  let base: Record<string, unknown> = {};
  if (typeof rawJson === "string" && rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      }
    } catch {
      base = {};
    }
  }
  const existing = Array.isArray(base.savedMemories)
    ? (base.savedMemories as SavedMemoryNotice[])
    : [];
  const byId = new Map<string, SavedMemoryNotice>();
  for (const item of existing) {
    if (item && typeof item.refinementId === "string" && item.refinementId) {
      byId.set(item.refinementId, item);
    }
  }
  for (const item of incoming) {
    if (item && typeof item.refinementId === "string" && item.refinementId) {
      byId.set(item.refinementId, { ...byId.get(item.refinementId), ...item });
    }
  }
  return JSON.stringify({
    ...base,
    savedMemories: Array.from(byId.values()),
  });
}

function stampContinuedMetadataJson(
  rawJson: string | null | undefined,
  isStreamErrorContent: boolean,
  continuedAt: string,
): string | null {
  let base: Record<string, unknown> = {};
  if (typeof rawJson === "string" && rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      }
    } catch {
      base = {};
    }
  }
  const status = base.completionStatus;
  const isResumableStatus =
    status === "failed" ||
    status === "cancelled" ||
    status === "budget_exhausted";
  if (!isResumableStatus && !isStreamErrorContent) {
    return null;
  }
  if (typeof base.continuedAt === "string" && base.continuedAt.length > 0) {
    return JSON.stringify(base);
  }
  return JSON.stringify({
    ...base,
    continuedAt,
  });
}

type ChatMessageWithMetadata = ChatMessage & LocalChatMessage;

interface ComposerTurnSettings {
  execPolicy: ExecPolicy;
  mode: ChatMode;
  modelOverride: string | null;
  connectionId: string | null;
  effortOverride: string | null;
}

/**
 * 排队和插队失败后的新回合不经过输入框的正常提交，这里在真正开流时
 * 补上当前输入框的命令沙箱、模式、模型和编排开关。
 * 若输入本轮显式携带了 `metadata.mode`（例如 `/plan <任务>` 或新对话落地页继承），
 * 优先尊重输入本轮的显式模式，否则回退到当前输入框的 `settings.mode`。
 */
function applyComposerTurnSettings<T extends { metadata?: Record<string, unknown> }>(
  input: T,
  settings: ComposerTurnSettings,
): T {
  const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
  metadata.execPolicy = settings.execPolicy;
  const explicitMode = input.metadata?.mode;
  const effectiveMode =
    explicitMode === "plan" || explicitMode === "agent"
      ? explicitMode
      : settings.mode;
  if (effectiveMode === "plan") metadata.mode = "plan";
  else delete metadata.mode;
  if (settings.modelOverride) metadata.model = settings.modelOverride;
  if (settings.connectionId) metadata.llmConnectionId = settings.connectionId;
  if (settings.effortOverride) metadata.reasoningEffort = settings.effortOverride;
  // R7：对象形式带深度与并发。布尔形式仍被宿主的 `resolveTurnOrchestration`
  // 接受（旧客户端），但用户调过的上限只有对象形式能到 sidecar。
  metadata.orchestration = readOrchestrationSetting();
  return { ...input, metadata };
}

function extractPersistedActions(
  messages: ChatMessageWithMetadata[] | undefined,
): Record<string, ExecutedAction[]> {
  const seeded: Record<string, ExecutedAction[]> = {};
  if (!messages || messages.length === 0) return seeded;
  for (const message of messages) {
    if (message.role !== "assistant" || !message.messageMetadata) continue;
    try {
      const metadata = JSON.parse(message.messageMetadata) as {
        executedActions?: ExecutedAction[];
      };
      if (
        Array.isArray(metadata.executedActions) &&
        metadata.executedActions.length > 0
      ) {
        seeded[message.id] = metadata.executedActions;
      }
    } catch {
      // Ignore malformed legacy metadata.
    }
  }
  return seeded;
}

function extractPersistedTimelines(
  messages: ChatMessageWithMetadata[] | undefined,
): Record<string, TurnBlock[]> {
  const seeded: Record<string, TurnBlock[]> = {};
  if (!messages || messages.length === 0) return seeded;
  for (const message of messages) {
    if (message.role !== "assistant" || !message.messageMetadata) continue;
    try {
      const metadata = JSON.parse(message.messageMetadata) as {
        timeline?: unknown;
      };
      const blocks = parseTurnBlocks(metadata.timeline);
      if (blocks) seeded[message.id] = blocks;
    } catch {
      // Ignore malformed legacy metadata.
    }
  }
  return seeded;
}

function extractPersistedDurations(
  messages: ChatMessageWithMetadata[] | undefined,
): Record<string, number> {
  const seeded: Record<string, number> = {};
  if (!messages || messages.length === 0) return seeded;
  for (const message of messages) {
    if (message.role !== "assistant" || !message.messageMetadata) continue;
    const durationMs = readPersistedDurationMs(message.messageMetadata);
    if (durationMs != null) seeded[message.id] = durationMs;
  }
  return seeded;
}

function extractPersistedTurnFiles(
  messages: ChatMessageWithMetadata[] | undefined,
): Record<string, TurnFile[]> {
  const seeded: Record<string, TurnFile[]> = {};
  if (!messages || messages.length === 0) return seeded;
  for (const message of messages) {
    if (message.role !== "assistant" || !message.messageMetadata) continue;
    try {
      const metadata = JSON.parse(message.messageMetadata) as {
        turnFiles?: unknown;
      };
      const files = parseTurnFiles(metadata.turnFiles);
      if (files) seeded[message.id] = files;
    } catch {
      // Ignore malformed legacy metadata.
    }
  }
  return seeded;
}

/** R6: 每回合的账单，从助手消息元数据水合（与 turnFiles 同法）。 */
function extractPersistedTurnUsage(
  messages: ChatMessageWithMetadata[] | undefined,
): Record<string, TurnUsage> {
  const seeded: Record<string, TurnUsage> = {};
  if (!messages || messages.length === 0) return seeded;
  for (const message of messages) {
    if (message.role !== "assistant" || !message.messageMetadata) continue;
    try {
      const metadata = JSON.parse(message.messageMetadata) as {
        usage?: unknown;
      };
      const usage = parseTurnUsage(metadata.usage);
      if (usage) seeded[message.id] = usage;
    } catch {
      // Ignore malformed legacy metadata.
    }
  }
  return seeded;
}

/**
 * 把注册表里的子代理并进重启后的面板（R7-2）。
 *
 * 与面板同一份数据源：注册行回答「这个会话派过谁」，落库事件回答「它们怎么
 * 结束的」。注册表不可用（sidecar 未起、旧版本没有这条 RPC）时原样返回——
 * 面板退化成本次挂载能看到的那些，比整块消失好。
 *
 * @param chatId 会话 id（也是父记录 id 的缺省值）。
 * @param persisted 落库事件水合出的「消息 id → 子代理」。
 * @param orderedIds 会话消息按时间顺序的 id。
 */
async function mergeRegistryChildren(
  chatId: string,
  persisted: Record<string, ChildInfo[]>,
  orderedIds: readonly string[],
): Promise<Record<string, ChildInfo[]>> {
  if (!hasHostBridge()) return persisted;
  try {
    const response = await getHostBridge()!.localBackend.request<{
      children?: Array<Record<string, unknown>>;
    }>({
      method: "GET",
      path: `/api/v2/children?session=${encodeURIComponent(chatId)}`,
    });
    return mergeSessionChildren(persisted, orderedIds, response.children ?? []);
  } catch {
    // 索引读不到不该让会话打不开：面板退化成事件流能重建的那些。
    return persisted;
  }
}

/**
 * Routing layer for `/agent/:chatId`.
 *
 * Component split (three layers, intentional):
 *   • AgentPage         — picks empty-state vs loader based on URL params.
 *   • AgentChatLoader   — fetches initial history via IPC. Renders a loading
 *     splash until messages arrive, THEN mounts AgentChatView. We do this
 *     because `useChatStream`'s reducer only consumes `initialMessages` on
 *     its first call (the framework hook uses `useReducer((s, a) => …, {
 *     messages: initialMessages ?? [] })` — the lazy initializer runs once);
 *     mounting the view eagerly with `null → []` then trying to backfill via
 *     `setMessages` is racy and loses the user's first turn if it lands
 *     during hydration.
 *   • AgentChatView     — owns the streaming reducer + all per-turn state
 *     (round counter, executed-actions queue). Remounts on `chatId` change
 *     via `key={chatId}` so the reducer is guaranteed fresh per chat.
 *
 * Sidebar / agent picker / new-chat continue to live in `AgentSidebar`
 * (mounted by `AgentLayout`); this file only worries about the chat detail.
 */
export function AgentPage() {
  const { chatId } = useParams<{ chatId?: string }>();
  // W1.2.1: bumped on branch switch / regenerate completion — remounting
  // the loader re-hydrates the message list from the re-projected store.
  const [branchTick, setBranchTick] = useState(0);
  const bumpBranchTick = useCallback(() => setBranchTick((t) => t + 1), []);

  if (!chatId) {
    return <EmptyChatGate />;
  }

  return (
    <AgentChatLoader
      key={`${chatId}:${branchTick}`}
      chatId={chatId}
      onBranchTick={bumpBranchTick}
    />
  );
}

/**
 * AgentChatLoader hydrates initial chat history before mounting the streaming
 * view. Two states it can be in:
 *   • `initialMessages === null` → spinner; effect still in flight.
 *   • `initialMessages !== null` → forward into AgentChatView with the array
 *     (possibly empty if the chat has no prior messages or hydration failed).
 *
 * Browser-preview mode (no electron bridge) short-circuits to an empty array
 * so the view at least renders the input.
 */
function AgentChatLoader({
  chatId,
  onBranchTick,
}: {
  chatId: string;
  onBranchTick: () => void;
}) {
  const [initialMessages, setInitialMessages] = useState<ChatMessage[] | null>(
    null,
  );
  const [initialExecutedActions, setInitialExecutedActions] = useState<
    Record<string, ExecutedAction[]>
  >({});
  const [initialTimelines, setInitialTimelines] = useState<
    Record<string, TurnBlock[]>
  >({});
  const [initialDurations, setInitialDurations] = useState<
    Record<string, number>
  >({});
  const [initialTurnFiles, setInitialTurnFiles] = useState<
    Record<string, TurnFile[]>
  >({});
  const [initialTurnUsage, setInitialTurnUsage] = useState<
    Record<string, TurnUsage>
  >({});
  const [initialOrchestrationChildren, setInitialOrchestrationChildren] =
    useState<Record<string, ChildInfo[]>>({});
  const [initialSuggestedReplies, setInitialSuggestedReplies] =
    useState<SuggestedRepliesState | null>(null);  // W7-1: 后端在 messages 响应里下发 interrupted（上一轮崩溃/强杀中断）。
  const [initialInterrupted, setInitialInterrupted] = useState(false);
  // 运行中回合的实时快照：切走再切回时用它在历史消息之上叠出「正在运行」
  // 的助手气泡 + 部分工具卡片 / 时间线。
  const [initialLiveStream, setInitialLiveStream] = useState<ChatLiveStream>({
    active: false,
  });
  const [hydrationError, setHydrationError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!hasHostBridge()) {
        if (!cancelled) setInitialMessages([]);
        return;
      }
      try {
        const bridge = getHostBridge()!;
        const [response, live] = await Promise.all([
          bridge.localBackend.request<{
            messages?: ChatMessageWithMetadata[];
            interrupted?: boolean;
          }>({
            method: "GET",
            path: `/api/v2/chats/${encodeURIComponent(chatId)}/messages?limit=200`,
          }),
          getChatLiveStream(chatId),
        ]);
        if (cancelled) return;
        const ordered = chronological(response.messages);
        setInitialMessages(ordered);
        setInitialExecutedActions(extractPersistedActions(response.messages));
        setInitialTimelines(extractPersistedTimelines(response.messages));
        setInitialDurations(extractPersistedDurations(response.messages));
        setInitialTurnFiles(extractPersistedTurnFiles(response.messages));
        setInitialTurnUsage(extractPersistedTurnUsage(response.messages));
        // R7-2：落库事件只覆盖「回合跑到了收尾」的情形。进程被杀时最后一条
        // assistant 消息可能没落库，那些子代理只存在于注册表里——不合并的话
        // 用户重开后看到的比实际派出去的少。
        //
        // 这一步必须**不阻塞**其余水合：注册表要跨进程问 sidecar，冷启动时
        // 它常返回 503（还没起）或慢到数秒。把首屏必需的状态（尤其
        // `initialInterrupted`——它决定「继续上次回复」卡片出不出现）排在它
        // 后面，用户就会看到一段空会话，CI 上则直接超时。
        const persistedChildren = extractPersistedOrchestrationChildren(
          response.messages,
        );
        setInitialOrchestrationChildren(persistedChildren);
        const messageIds = ordered.map((message) => message.id);
        void mergeRegistryChildren(chatId, persistedChildren, messageIds)
          .then((merged) => {
            // 挂载已卸载或切了会话就不再回填，避免把旧会话的子代理写进新会话。
            if (cancelled) return;
            setInitialOrchestrationChildren(merged);
          })
          .catch(() => {
            // 合并是增强项：拿不到注册表时保留事件流能重建的那些。
          });
        setInitialSuggestedReplies(
          extractLatestSuggestedReplies(
            ordered as ChatMessageWithMetadata[],
          ),
        );
        setInitialInterrupted(response.interrupted === true);
        setInitialLiveStream(live ?? { active: false });
      } catch (err) {
        if (cancelled) return;
        setHydrationError(err instanceof Error ? err.message : String(err));
        setInitialMessages([]);
        setInitialExecutedActions({});
        setInitialTimelines({});
        setInitialDurations({});
        setInitialTurnFiles({});
        setInitialTurnUsage({});
        setInitialOrchestrationChildren({});
        setInitialSuggestedReplies(null);
        setInitialInterrupted(false);
        setInitialLiveStream({ active: false });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [chatId]);

  if (initialMessages === null) {
    return (
      <div className="flex h-full w-full items-center justify-center text-xs text-agent-muted-foreground">
        {t("Loading chat history…")}
      </div>
    );
  }

  return (
    <AgentChatView
      key={chatId}
      chatId={chatId}
      initialMessages={initialMessages}
      initialExecutedActions={initialExecutedActions}
      initialTimelines={initialTimelines}
      initialDurations={initialDurations}
      initialTurnFiles={initialTurnFiles}
      initialTurnUsage={initialTurnUsage}
      initialOrchestrationChildren={initialOrchestrationChildren}
      initialSuggestedReplies={initialSuggestedReplies}
      initialInterrupted={initialInterrupted}
      initialLiveStream={initialLiveStream}
      hydrationError={hydrationError}
      onBranchTick={onBranchTick}
    />
  );
}

interface AgentChatViewProps {
  chatId: string;
  initialMessages: ChatMessage[];
  initialExecutedActions: Record<string, ExecutedAction[]>;
  initialTimelines: Record<string, TurnBlock[]>;
  initialDurations: Record<string, number>;
  initialTurnFiles: Record<string, TurnFile[]>;
  initialTurnUsage: Record<string, TurnUsage>;
  initialOrchestrationChildren: Record<string, ChildInfo[]>;
  initialSuggestedReplies: SuggestedRepliesState | null;
  /** W7-1: 打开会话时上一轮处于中断态（崩溃/强杀，无完成记录）。 */
  initialInterrupted: boolean;
  /** 打开会话时的运行中回合快照（切回恢复运行状态用）。 */
  initialLiveStream: ChatLiveStream;
  hydrationError: string | null;
  onBranchTick: () => void;
}

function AgentChatView({
  chatId,
  initialMessages,
  initialExecutedActions,
  initialTimelines,
  initialDurations,
  initialTurnFiles,
  initialTurnUsage,
  initialOrchestrationChildren,
  initialSuggestedReplies,
  initialInterrupted,
  initialLiveStream,
  hydrationError,
  onBranchTick,
}: AgentChatViewProps) {
  const ctx = useOutletContext<AgentOutletContext>();
  const chat = ctx.chats.find((c) => c.id === chatId) ?? null;
  const agent =
    (chat?.agentId ? ctx.agents.find((a) => a.id === chat.agentId) : null) ??
    null;

  // 当前会话绑定的项目 — Codex 式 cwd 指示：输入框上方显示项目名徽章，
  // 点击可关联到其他项目 / 修改项目目录 / 移出项目。无项目会话不显示。
  const showProjectsChrome = hostToolChrome("projects");
  const { projects, refresh: fetchProjects } = useProjects();
  const chatProject = chat?.projectId
    ? (projects.find((p) => p.id === chat.projectId) ?? null)
    : null;
  const initialSessionMode = useMemo(
    () => readChatModeForSession(chatId, initialMessages),
    [chatId, initialMessages],
  );
  // 插队 / 排队在开流或注入时读这里，而不是排队那一刻的闭包。
  const composerSettingsRef = useRef<ComposerTurnSettings>({
    execPolicy: readStoredExecPolicy(),
    mode: initialSessionMode,
    modelOverride: null,
    connectionId: null,
    effortOverride: null,
  });
  const transport = useMemo(() => {
    const inner = createHostChatTransport(chatId);
    return {
      cancelActive: () => inner.cancelActive(),
      waitForIdle: () => inner.waitForIdle(),
      stream: (
        input: { content: string; metadata?: Record<string, unknown> },
        onEvent: (event: SSEEvent) => void,
      ) => inner.stream(applyComposerTurnSettings(input, composerSettingsRef.current), onEvent),
      steer: (content: string) => {
        if (!inner.steer) return Promise.resolve(false);
        return inner.steer(content, {
          execPolicy: composerSettingsRef.current.execPolicy,
        });
      },
    };
  }, [chatId]);

  // 4.6a 后台任务：header 角标与消息列尾部的终态卡共用这一份订阅，两处
  // 因此不会各拉一次任务表、也不会显示互相错位的状态。
  const {
    tasks,
    finished: finishedTasks,
    dismissFinished,
  } = useChatTasks(chatId);
  const {
    goal,
    loops,
    refreshGoal,
    refreshLoops,
  } = useGoalAndLoops(chatId);
  const handleInspectTask = useCallback(
    (task: InspectTaskInput) => {
      ctx.inspectTask({
        id: task.id,
        chatId: task.chatId,
        title: inspectTaskTitle(task),
        ...(task.recordId ? { recordId: task.recordId } : {}),
        ...(task.live ? { live: true } : {}),
      });
    },
    [ctx],
  );
  // ── 运行中回合的实时快照（切走再切回时恢复运行状态）─────────────────
  // 回合不因切页而取消（见下方：卸载时不再 cancelActive），但流式 SSE 只
  // 流向发起 fetch 的那个 mount；切回后的新 mount 靠轮询 GET /live-stream
  // 把「正在运行 + 部分产出」恢复出来。initialLiveStream 是挂载时同步拿到的
  // 首帧，之后由轮询持续刷新。
  const [liveStream, setLiveStream] = useState<ChatLiveStream>(initialLiveStream);
  const liveStreamEpochRef = useRef(0);

  // ── executed_actions plumbing ────────────────────────────────────────
  // Local-backend emits `{type: 'executed_actions', actions: [...]}` AFTER each
  // tool-call round; chat-transport.ts maps it to {type: 'agent',
  // event: 'executed_actions', payload}. The framework's `useChatStream`
  // doesn't know what to do with it, so it surfaces it via `onUnknownEvent`.
  //
  // Display invariant:
  //   • While streaming, render under the *latest* assistant message via
  //     `currentTurnActions` (its framework-assigned id isn't reconciled with
  //     the DB id yet — keying by index/recency is the only option).
  //   • When the backend emits `message_id` at stream end, flush the queue
  //     into `executedActionsByMessageId[msgId]` so the card survives
  //     scrolling away / refreshing.
  //
  // History is lost on page reload because local-backend doesn't (yet) persist
  // executed_actions per message — when we hydrate from
  // `/api/v2/chats/:id/messages`, only the inline text summary survives. The
  // card surface degrades to the text summary in that case, which is still
  // readable. Phase 2c can address with a `GET /messages?include=actions`
  // expansion.
  const [executedActionsByMessageId, setExecutedActionsByMessageId] = useState<
    Record<string, ExecutedAction[]>
  >(initialExecutedActions);
  const [currentTurnActions, setCurrentTurnActions] = useState<
    ExecutedAction[]
  >([]);
  const [timelineByMessageId, setTimelineByMessageId] = useState<
    Record<string, TurnBlock[]>
  >(initialTimelines);
  const [currentTurnTimeline, setCurrentTurnTimeline] = useState<
    TurnBlock[] | undefined
  >(undefined);
  const pendingTimelineRef = useRef<TurnBlock[]>([]);
  const [durationByMessageId, setDurationByMessageId] = useState<
    Record<string, number>
  >(initialDurations);
  // 回合产物文件列表：与 executedActions 同款 reconcile 模式——live 回合
  // 先挂 pendingTurnFilesRef，`message_id` 事件到达时归档到落库 id 上；
  // 历史回合由 initialTurnFiles 从 messageMetadata.turnFiles 水合。
  const [turnFilesByMessageId, setTurnFilesByMessageId] = useState<
    Record<string, TurnFile[]>
  >(initialTurnFiles);
  // 当轮产物：turn_files 事件到达（流尾声）到 message_id 归档之间，以及
  // 归档后占位 id 消息仍在屏上的这段时间，都靠它渲染尾部消息的文件列表。
  const [currentTurnFiles, setCurrentTurnFiles] = useState<TurnFile[]>([]);
  const pendingTurnFilesRef = useRef<TurnFile[]>([]);
  // R6 同款：turn_usage 也赶在 message_id 之前到，随同一批队列归档。
  const [turnUsageByMessageId, setTurnUsageByMessageId] = useState<
    Record<string, TurnUsage>
  >(initialTurnUsage);
  const [currentTurnUsage, setCurrentTurnUsage] = useState<TurnUsage | undefined>(
    undefined,
  );
  const pendingTurnUsageRef = useRef<TurnUsage | undefined>(undefined);
  const turnStartedAtRef = useRef<number | null>(null);
  const [currentTurnStartedAtMs, setCurrentTurnStartedAtMs] = useState<
    number | undefined
  >(undefined);
  const pendingDurationMessageIdRef = useRef<string | null>(null);
  const [currentLlmSpeed, setCurrentLlmSpeed] = useState<LlmSpeedSnapshot | undefined>(
    undefined,
  );
  const currentLlmSpeedRef = useRef<LlmSpeedSnapshot | null>(null);
  const [llmSpeedByMessageId, setLlmSpeedByMessageId] = useState<
    Record<string, LlmSpeedSnapshot>
  >({});
  // P3.1 编排：本轮子代理生命周期（orchestration_child SSE 事件累积），
  // 与 currentTurnActions 同款 reconcile 模式（message_id 落库后按键归档）。
  const [currentTurnChildren, setCurrentTurnChildren] = useState<ChildInfo[]>([]);
  const [orchestrationChildrenByMessageId, setOrchestrationChildrenByMessageId] =
    useState<Record<string, ChildInfo[]>>(initialOrchestrationChildren);
  const pendingChildrenRef = useRef<ChildInfo[]>([]);
  // Spawn clocks for the live turn, so the elapsed column has a start time
  // even before the child's terminal event arrives.
  const pendingChildSpawnsRef = useRef<Map<string, number>>(new Map());
  // Round counter for the in-flight turn. Bumped on every `round_end` event
  // emitted by chat-transport (was previously suppressed). Driving this state
  // lets `StreamingStatus` render "Round 2 · 继续推理..." between LLM bursts —
  // before this signal, the UI looked frozen whenever the model paused to
  // wait for tool results.
  const [currentRound, setCurrentRound] = useState(1);
  // Live "reconnecting" state for the in-flight turn. Set by the backend's
  // `turn_retry` notice, cleared when the round ends or the stream settles —
  // a retry that succeeded leaves no trace in the UI or in history.
  const [retryState, setRetryState] = useState<RetryState | null>(null);
  const navigate = useNavigate();
  // Holds the latest in-flight actions for the `message_id` reconciliation
  // — `useState`'s setter sees the latest value via the functional update
  // form, but we keep this ref so the reconciliation event handler can read
  // synchronously without race conditions across React 18's batching.
  //
  // Note: `useChatStream` keeps the current assistant message's placeholder id;
  // it does not patch it to the backend DB id when `message_id` arrives. So we
  // keep `currentTurnActions` visible until the next submit, while also storing
  // the DB-id keyed copy for history after refresh.
  const pendingActionsRef = useRef<ExecutedAction[]>([]);

  // ── Plan 模式（对标 Codex：会话级状态隔离 + 结构化 <proposed_plan> 识别）──
  // mode 按 chatId 隔离存储在 sessionStorage（不跨会话串台，刷新后按会话消息恢复）。
  const [mode, setMode] = useState<ChatMode>(initialSessionMode);
  const [execPolicy, setExecPolicy] = useState<ExecPolicy>(readStoredExecPolicy);
  const [dismissedPlanVersion, setDismissedPlanVersion] = useState(0);
  const [planContextPercent, setPlanContextPercent] = useState<number | null>(null);
  const wasStreamingRef = useRef(false);
  const [suggestedReplies, setSuggestedReplies] =
    useState<SuggestedRepliesState | null>(initialSuggestedReplies);
  const [tailAssistantDbId, setTailAssistantDbId] = useState<string | null>(
    initialSuggestedReplies?.messageId ?? null,
  );
  const tailAssistantDbIdRef = useRef<string | null>(tailAssistantDbId);
  tailAssistantDbIdRef.current = tailAssistantDbId;
  const [manualMemoryNotice, setManualMemoryNotice] = useState<SavedMemoryNotice | null>(null);
  const handleOpenMemorySettings = useCallback(
    (target: { scope: "user" | "workspace" | "tenant"; scopeId: string }) => {
      navigate(buildMemorySettingsUrl(target));
    },
    [navigate],
  );

  const handleModeChange = useCallback(
    (next: ChatMode) => {
      const clamped = clampWebChatMode(next);
      composerSettingsRef.current = {
        ...composerSettingsRef.current,
        mode: clamped,
      };
      setMode(clamped);
      writeChatModeForSession(chatId, clamped);
    },
    [chatId],
  );

  const handleExecPolicyChange = useCallback((next: ExecPolicy) => {
    setExecPolicy(next);
    persistExecPolicy(next);
  }, []);

  const [liveMetadataByMessageId, setLiveMetadataByMessageId] = useState<
    Record<string, string>
  >({});
  const [tailLiveMetadata, setTailLiveMetadata] = useState<string | null>(null);
  const tailLiveMetadataRef = useRef<string | null>(null);
  const latestMessagesRef = useRef<ChatMessage[]>(initialMessages ?? []);

  const handleUnknownEvent = useCallback((event: SSEEvent) => {
    const ev = event as any;
    if (ev.type !== "agent") return;
    if (ev.event === "executed_actions") {
      const actions = ev.payload?.actions as ExecutedAction[] | undefined;
      if (Array.isArray(actions)) {
        // Local-backend always emits the full accumulated list; replace, don't
        // append, to avoid double-rendering when the round re-fires.
        pendingActionsRef.current = actions;
        setCurrentTurnActions(actions);
      }
      return;
    }
    if (ev.event === "turn_timeline") {
      const blocks = parseTurnBlocks(ev.payload?.blocks);
      if (blocks) {
        pendingTimelineRef.current = blocks;
        setCurrentTurnTimeline(blocks);
      }
      return;
    }
    if (ev.event === "llm_speed") {
      const snap = parseLlmSpeedPayload(ev.payload);
      if (!snap) return;
      currentLlmSpeedRef.current = snap;
      setCurrentLlmSpeed(snap);
      return;
    }
    if (ev.event === "turn_files") {
      // 回合收尾时后端发一次（在 message_id 之前）；先挂 pending，
      // message_id 到达时随其他队列一起归档。
      const files = parseTurnFiles(ev.payload?.files);
      if (files) {
        pendingTurnFilesRef.current = files;
        setCurrentTurnFiles(files);
      }
      return;
    }
    if (ev.event === "turn_usage") {
      // R6：同 turn_files，收尾时发一次，message_id 到达时归档到落库 id。
      // 解析失败不打断回合——账单缺一块比丢一整个回合轻。
      const usage = parseTurnUsage(ev.payload?.usage);
      if (usage) {
        pendingTurnUsageRef.current = usage;
        setCurrentTurnUsage(usage);
      }
      return;
    }
    if (ev.event === "round_end") {
      // chat-transport surfaces `completion executing` as round_end. Bumping
      // the counter here is safe even if the round emits no tools — the
      // status component only switches to "Round N" labelling once N > 1.
      // `completion cancelled`（用户 Stop / 窗口关闭）也会落到 round_end，
      // 这不是新一轮，跳过计数。
      if (ev.payload?.status === "cancelled") return;
      setCurrentRound((r) => r + 1);
      // A new round means the previous request finished (or was replaced), so
      // any "reconnecting" line belongs to the round that is now over.
      setRetryState(null);
      return;
    }
    if (ev.event === "turn_retry") {
      // The backend announces each retry; the first one starts the clock the
      // status line counts from. Later ones keep it so the count is the whole
      // wait, not just the latest attempt.
      const delayMs =
        typeof ev.payload?.delayMs === "number" ? ev.payload.delayMs : undefined;
      const reason =
        typeof ev.payload?.reason === "string" && ev.payload.reason
          ? ev.payload.reason
          : undefined;
      const retryIndex =
        typeof ev.payload?.retryIndex === "number" ? ev.payload.retryIndex : undefined;
      setRetryState((prev) => ({
        startedAt: prev?.startedAt ?? Date.now(),
        ...(delayMs !== undefined ? { delayMs } : {}),
        ...(reason ? { reason } : {}),
        ...(retryIndex !== undefined ? { retryIndex } : {}),
      }));
      return;
    }
    if (ev.event === "orchestration_child") {
      const childId = ev.payload?.childId as string | undefined;
      const kind = ev.payload?.kind as string | undefined;
      if (!childId || !kind) return;
      // One fold for both paths: the live list and the replayed one must not
      // disagree about what an event means (status, usage, elapsed).
      pendingChildrenRef.current = applyChildEvent(
        pendingChildrenRef.current,
        ev.payload as Record<string, unknown>,
        pendingChildSpawnsRef.current,
      );
      setCurrentTurnChildren(pendingChildrenRef.current);
      return;
    }
    if (ev.event === "message_id") {
      const messageId = ev.payload?.messageId as string | undefined;
      if (!messageId) return;
      pendingDurationMessageIdRef.current = messageId;
      const queuedSpeed = currentLlmSpeedRef.current;
      if (queuedSpeed) {
        setLlmSpeedByMessageId((prev) => ({
          ...prev,
          [messageId]: queuedSpeed,
        }));
      }
      const queued = pendingActionsRef.current;
      if (queued.length > 0) {
        setExecutedActionsByMessageId((prev) => ({
          ...prev,
          [messageId]: queued,
        }));
      }
      pendingActionsRef.current = [];
      const queuedTimeline = pendingTimelineRef.current;
      if (queuedTimeline.length > 0) {
        setTimelineByMessageId((prev) => ({
          ...prev,
          [messageId]: queuedTimeline,
        }));
      }
      pendingTimelineRef.current = [];
      const queuedChildren = pendingChildrenRef.current;
      if (queuedChildren.length > 0) {
        setOrchestrationChildrenByMessageId((prev) => ({
          ...prev,
          [messageId]: queuedChildren,
        }));
      }
      pendingChildrenRef.current = [];
      const queuedTurnFiles = pendingTurnFilesRef.current;
      if (queuedTurnFiles.length > 0) {
        setTurnFilesByMessageId((prev) => ({
          ...prev,
          [messageId]: queuedTurnFiles,
        }));
      }
      pendingTurnFilesRef.current = [];
      const queuedTurnUsage = pendingTurnUsageRef.current;
      if (queuedTurnUsage) {
        setTurnUsageByMessageId((prev) => ({
          ...prev,
          [messageId]: queuedTurnUsage,
        }));
      }
      pendingTurnUsageRef.current = undefined;
      setTailAssistantDbId(messageId);
      const persistedMetadata = ev.payload?.messageMetadata;
      if (typeof persistedMetadata === "string" && persistedMetadata) {
        tailLiveMetadataRef.current = persistedMetadata;
        setTailLiveMetadata(persistedMetadata);
        setLiveMetadataByMessageId((prev) => ({
          ...prev,
          [messageId]: persistedMetadata,
        }));
      }
    }
    // AI 标题更新走的是后台 IPC 广播（chat-title-updated）而不是 SSE——
    // 见 AgentLayout 里的订阅。SSE 通道在 [DONE] 之后就不再监听了，title-gen
    // 是 fire-and-forget 的，所以这边不需要也不应该处理 chat_title_updated。
  }, []);

  // 前端流式连接断开（浏览器/网络层）时，后端回合可能仍在运行。不要停在
  // 「请求失败：network error」；立即 remount 做一次对账：
  //   - 后端仍 active → 新 mount 从 /live-stream 快照继续展示；
  //   - 后端已结束 → 新 mount 从 /messages 拉最终落库消息。
  // 这样就不需要用户手动刷新页面。
  const handleStreamError = useCallback(() => {
    onBranchTick();
  }, [onBranchTick]);

  const {
    messages,
    isStreaming,
    sendUserMessage,
    resumeTurn,
    steerOrFollowUpUserMessage,
    followUpUserMessage,
    pendingFollowUps,
    removeFollowUp,
    setMessages,
    appendMessage,
  } = useChatStream({
    transport,
    initialMessages,
    onUnknownEvent: handleUnknownEvent,
    onStreamError: handleStreamError,
  });
  latestMessagesRef.current = messages;
  const awaitingRemoteActiveSnapshotRef = useRef(false);
  useEffect(() => {
    awaitingRemoteActiveSnapshotRef.current = false;
    tailLiveMetadataRef.current = null;
    setTailLiveMetadata(null);
  }, [chatId]);

  useEffect(() => {
    const bridge = getHostBridge();
    if (!bridge?.onPackEvent) return;
    const offStarted = bridge.onPackEvent('chat-turn-started', (value) => {
      const payload = value as { chatId?: string };
      if (payload.chatId === chatId) {
        awaitingRemoteActiveSnapshotRef.current = true;
        liveStreamEpochRef.current += 1;
        setLiveStream((current) => ({ ...current, active: true }));
      }
    });
    const offFinished = bridge.onPackEvent('chat-turn-finished', (value) => {
      const payload = value as { chatId?: string };
      if (payload.chatId !== chatId) return;
      awaitingRemoteActiveSnapshotRef.current = false;
      liveStreamEpochRef.current += 1;
      setLiveStream({ active: false });
      void bridge.localBackend.request<{
        messages?: LocalChatMessage[];
      }>({
        method: "GET",
        path: `/api/v2/chats/${encodeURIComponent(chatId)}/messages?limit=200`,
      }).then((response) => {
        if (response.messages) setMessages(chronological(response.messages));
      });
    });
    const offMemorySaved = bridge.onPackEvent("memory:saved", (value) => {
      const payload = value as {
        chatId?: string;
        messageId?: string;
        savedMemories?: SavedMemoryNotice[];
      };
      if (payload.chatId !== chatId || !payload.messageId) return;
      if (!Array.isArray(payload.savedMemories) || payload.savedMemories.length === 0) return;
      const incoming = payload.savedMemories;
      const targetId = payload.messageId;
      const isTail = targetId === tailAssistantDbIdRef.current;
      if (isTail) {
        const mergedTail = mergeSavedMemoriesJson(tailLiveMetadataRef.current, incoming);
        tailLiveMetadataRef.current = mergedTail;
        setTailLiveMetadata(mergedTail);
      }
      setLiveMetadataByMessageId((prev) => {
        const next = {
          ...prev,
          [targetId]: mergeSavedMemoriesJson(prev[targetId], incoming),
        };
        if (isTail) {
          const last = latestMessagesRef.current[latestMessagesRef.current.length - 1];
          if (last?.role === "assistant") {
            next[last.id] = mergeSavedMemoriesJson(
              next[last.id] ?? tailLiveMetadataRef.current,
              incoming,
            );
          }
        }
        return next;
      });
      const currentList = latestMessagesRef.current;
      let changed = false;
      const nextMessages = currentList.map((m, idx) => {
        const matchesTail =
          isTail && idx === currentList.length - 1 && m.role === "assistant";
        if (m.id !== targetId && !matchesTail) return m;
        const currentMeta = (m as ChatMessageWithMetadata).messageMetadata;
        changed = true;
        return {
          ...m,
          messageMetadata: mergeSavedMemoriesJson(
            typeof currentMeta === "string" ? currentMeta : null,
            incoming,
          ),
        } as ChatMessage;
      });
      if (changed) {
        setMessages(nextMessages);
      }
    });
    return () => {
      offStarted();
      offFinished();
      offMemorySaved();
    };
  }, [chatId, setMessages]);

  // ── 切回恢复：远端回合仍在跑，但本 mount 不是发起者 ──────────────────
  // useChatStream.isStreaming 只在本 mount 自己发起的流时为 true；切回后的
  // 新 mount 没发起流，所以 isStreaming=false，但后端快照 liveStream.active
  // 为 true —— 此时用快照叠出「正在运行」的助手气泡 + 部分工具卡片/时间线。
  const remoteStreaming = liveStream.active === true && !isStreaming;
  // 切回运行中的远端回合时，本 mount 没有 useChatStream 的本地队列。显式
  // 保留 Enter 排队的消息，等远端回合结束后再由本 mount 依次发出。
  const [remoteFollowUps, setRemoteFollowUps] = useState<string[]>([]);
  const remoteFollowUpsRef = useRef<string[]>([]);
  const updateRemoteFollowUps = useCallback((update: (current: string[]) => string[]) => {
    const next = update(remoteFollowUpsRef.current);
    remoteFollowUpsRef.current = next;
    setRemoteFollowUps(next);
  }, []);

  // 远端轮中转向：transport.steer 按 chatId 找活跃流，天然支持「切回后注入」
  // ——不像 useChatStream.steerOrFollowUpUserMessage 那样被本地 isStreamingRef
  // 卡住。注入成功后把用户消息追加到本地 transcript（与正常转向一致）。
  const steerRemote = useCallback(
    async (text: string): Promise<SteerOutcome> => {
      const steer = transport.steer;
      const ok = steer ? await steer(text) : false;
      if (ok) {
        appendMessage({
          id: `user_steer_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
          role: "user",
          content: text,
          createdAt: new Date().toISOString(),
        });
        return "steered";
      }
      // 回合可能恰好已结束——回落 queued，由 handleSteer 放进远端待发
      // 队列；轮询确认回合结束后先对账历史，再启动下一轮。
      return "queued";
    },
    [transport, appendMessage],
  );

  // 轮询运行中回合的快照，直到它结束。
  useEffect(() => {
    if (!remoteStreaming) return;
    let cancelled = false;
    const epoch = liveStreamEpochRef.current;
    const poll = async () => {
      try {
        const next = await getChatLiveStream(chatId);
        if (!cancelled && liveStreamEpochRef.current === epoch) {
          if (next?.active) {
            awaitingRemoteActiveSnapshotRef.current = false;
          } else if (awaitingRemoteActiveSnapshotRef.current) {
            return;
          }
          setLiveStream(next ?? { active: false });
        }
      } catch {
        /* 保持上一帧快照 */
      }
    };
    void poll();
    const id = window.setInterval(poll, 750);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [chatId, remoteStreaming]);

  // 快照从 active=true → false 的边沿在 handleSubmit 声明后处理：没有排队
  // 消息时重新水合，有排队消息时直接启动下一轮。
  const wasLiveActiveRef = useRef(liveStream.active === true);

  // W7-1: 中断提示卡的可见性。初值来自 messages 响应的 interrupted 标记；
  // 点击「继续」/「忽略」或用户手动发起新一轮时本地清除（继续成功后后端的
  // turn_active 标记已随回复落库清除，重新加载不会再报）。
  const [interrupted, setInterrupted] = useState(initialInterrupted);

  // 监听 streaming 结束沿：冻结本轮墙钟，写进 durationByMessageId（占位 id + 落库 id），
  // 折叠条才能在刷新前显示「工作了 …」。
  useEffect(() => {
    if (wasStreamingRef.current && !isStreaming) {
      const started = turnStartedAtRef.current;
      if (started != null) {
        const elapsed = Math.max(0, Date.now() - started);
        const lastAssistant = [...messages]
          .reverse()
          .find((item) => item.role === "assistant");
        setDurationByMessageId((prev) => {
          const next = { ...prev };
          if (lastAssistant) next[lastAssistant.id] = elapsed;
          if (pendingDurationMessageIdRef.current) {
            next[pendingDurationMessageIdRef.current] = elapsed;
          }
          return next;
        });
        const snap = currentLlmSpeedRef.current;
        if (snap) {
          const frozen: LlmSpeedSnapshot = {
            ...snap,
            live: false,
            requestStartedAt: null,
            elapsedMs: snap.elapsedMs,
          };
          currentLlmSpeedRef.current = frozen;
          setCurrentLlmSpeed(frozen);
          setLlmSpeedByMessageId((prev) => {
            const next = { ...prev };
            if (lastAssistant) next[lastAssistant.id] = frozen;
            if (pendingDurationMessageIdRef.current) {
              next[pendingDurationMessageIdRef.current] = frozen;
            }
            return next;
          });
        }
      }
    }
    wasStreamingRef.current = isStreaming;
  }, [isStreaming, messages]);

  // 真正中断后端 agent 循环；流保持运行态直到后端发回 cancelled done，
  // 避免界面提前恢复发送后，新回合被仍在清理的旧回合以 409 拒绝。
  const handleCancel = useCallback(() => {
    transport.cancelActive();
    updateRemoteFollowUps(() => []);
  }, [transport, updateRemoteFollowUps]);

  // Reset the in-flight queue on every new user submit. We do this in a
  // wrapper rather than directly in `handleUnknownEvent`, because there's no
  // distinct SSE event for "turn started" — `user_message` is suppressed by
  // chat-transport, and tokens just start streaming.
  // 模型选择器的每轮覆盖：null = 跟随全局设置 / 厂商预制。网关目录由
  // ModelPicker 自取（GET /api/v2/llm/models → sidecar models.list）。
  const canConfigureLlm = hasHostBridge() && settingsChrome("llm");
  const chatModel = useChatModelSelection(canConfigureLlm, chatId);
  const modelOverride = chatModel.selection?.model ?? null;
  const connectionId = chatModel.selection?.connectionId ?? null;
  useEffect(() => {
    notifyActiveLlmConnection(connectionId);
    return () => notifyActiveLlmConnection(null);
  }, [connectionId]);
  const effortOverride = chatModel.effort;
  const setEffortOverride = chatModel.setEffort;
  composerSettingsRef.current = {
    execPolicy,
    mode,
    modelOverride,
    connectionId,
    effortOverride,
  };
  const {
    status: credentialStatus,
    loading: credentialLoading,
    missing: missingLlmKey,
    refresh: refreshLlmCredential,
  } = useLlmCredentialStatus(canConfigureLlm, connectionId ?? undefined);
  const [llmModalMode, setLlmModalMode] = useState<LlmModalOpenMode>("closed");
  const [interceptStillMissing, setInterceptStillMissing] = useState(false);
  const pendingChatSubmitRef = useRef<{
    input: { content: string; metadata?: Record<string, unknown> };
    resolve: () => void;
    reject: (err: Error) => void;
  } | null>(null);

  const openChatLlmSettings = useCallback(
    (preferredMode?: "manual" | "onboarding") => {
      setInterceptStillMissing(false);
      setLlmModalMode(preferredMode ?? (missingLlmKey ? "onboarding" : "manual"));
    },
    [missingLlmKey],
  );

  const dispatchChatTurn = useCallback(
    (input: { content: string; metadata?: Record<string, unknown> }) => {
      trackBehavior('composer_send', {
        empty: !input.content.trim(),
        mode: input.metadata?.mode === 'plan' ? 'plan' : 'agent',
        execPolicy,
        length: input.content.trim().length,
      });
      pendingActionsRef.current = [];
      setCurrentTurnActions([]);
      pendingTimelineRef.current = [];
      setCurrentTurnTimeline([]);
      pendingChildrenRef.current = [];
      setCurrentTurnChildren([]);
      pendingChildSpawnsRef.current = new Map();
      pendingTurnFilesRef.current = [];
      setCurrentTurnFiles([]);
      pendingTurnUsageRef.current = undefined;
      setCurrentTurnUsage(undefined);
      setCurrentRound(1);
      setRetryState(null);
      const started = Date.now();
      turnStartedAtRef.current = started;
      setCurrentTurnStartedAtMs(started);
      pendingDurationMessageIdRef.current = null;
      currentLlmSpeedRef.current = null;
      setCurrentLlmSpeed(undefined);
      // 手动发起新一轮即取代中断态——用户已经继续往前走了。
      setInterrupted(false);
      setSuggestedReplies(null);
      setTailAssistantDbId(null);
      // 模型选择器的每轮覆盖随 metadata 下发：model 覆盖设置里的全局
      // 模型；reasoningEffort 由 sidecar 按目录严格校验（不支持即报错，
      // 不静默丢弃）。都为 null 时保持设置/预制默认。
      const metadata = {
        ...input.metadata,
        ...(modelOverride ? { model: modelOverride } : {}),
        ...(connectionId ? { llmConnectionId: connectionId } : {}),
        ...(effortOverride ? { reasoningEffort: effortOverride } : {}),
        ...(execPolicy === "full" ? { execPolicy: "full" } : {}),
        orchestration: readOrchestrationSetting(),
      };
      const prevTailMeta = tailLiveMetadataRef.current;
      if (prevTailMeta) {
        const last = latestMessagesRef.current[latestMessagesRef.current.length - 1];
        if (last?.role === "assistant") {
          setLiveMetadataByMessageId((prev) => ({ ...prev, [last.id]: prevTailMeta }));
        }
      }
      tailLiveMetadataRef.current = null;
      setTailLiveMetadata(null);
      return sendUserMessage({
        ...input,
        metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
      });
    },
    [
      sendUserMessage,
      modelOverride,
      connectionId,
      effortOverride,
      execPolicy,
    ],
  );

  const handleSubmit = useCallback(
    (input: { content: string; metadata?: Record<string, unknown> }) => {
      const trimmedCmd = input.content.trim();
      const memoryCmd = parseMemorySlashCommand(trimmedCmd);
      if (memoryCmd) {
        if (memoryCmd.kind === "open-settings") {
          navigate(
            buildMemorySettingsUrl(
              chatProject
                ? { scope: "workspace", scopeId: chatProject.folderPath }
                : { scope: "user", scopeId: "default" },
            ),
          );
          return;
        }
        if (memoryCmd.kind === "missing-content") {
          setNewChatError(t("Usage: /refine <preference or project rule to remember>"));
          return;
        }
        if (hasHostBridge()) {
          const scope = chatProject ? ("workspace" as const) : ("user" as const);
          const scopeId = chatProject?.folderPath ?? "default";
          void proposeMemoryRefinement({
            scope,
            ...(chatProject ? { scopeId: chatProject.folderPath } : {}),
            chatId,
            turnId: `slash_${Date.now()}`,
            content: memoryCmd.content,
          })
            .then((res) => {
              if (res.accepted && res.meta) {
                setNewChatError(null);
                setManualMemoryNotice({
                  refinementId: res.meta.id,
                  scope: res.meta.scope,
                  scopeId,
                  summary: memoryCmd.content.slice(0, 72),
                });
              } else {
                setNewChatError(
                  t("This memory rule was previously withdrawn or conflicts with manual edits."),
                );
              }
            })
            .catch((err: unknown) =>
              setNewChatError(err instanceof Error ? err.message : String(err)),
            );
        }
        return;
      }
      if (/^\/compact(?:\s+|$)/i.test(trimmedCmd) && hasHostBridge()) {
        const focusArg = trimmedCmd.replace(/^\/compact\s*/i, "").trim();
        void compactChat(chatId, focusArg ? { focus: focusArg } : {})
          .then((res) => {
            if (res.compacted > 0) {
              onBranchTick();
            }
          })
          .catch((err: unknown) =>
            setNewChatError(err instanceof Error ? err.message : String(err)),
          );
        return;
      }
      if (canConfigureLlm && missingLlmKey) {
        if (pendingChatSubmitRef.current) {
          pendingChatSubmitRef.current.reject(createCredentialSetupCancelledError());
          pendingChatSubmitRef.current = null;
        }
        return new Promise<void>((resolve, reject) => {
          pendingChatSubmitRef.current = { input, resolve, reject };
          setInterceptStillMissing(false);
          setLlmModalMode("intercept");
        });
      }
      return dispatchChatTurn(input);
    },
    [
      chatId,
      onBranchTick,
      chatProject,
      navigate,
      canConfigureLlm,
      missingLlmKey,
      dispatchChatTurn,
    ],
  );

  const handleCloseChatLlmModal = useCallback(() => {
    const pending = pendingChatSubmitRef.current;
    pendingChatSubmitRef.current = null;
    setInterceptStillMissing(false);
    setLlmModalMode("closed");
    if (pending) {
      pending.reject(createCredentialSetupCancelledError());
    }
  }, []);

  const handleSavedChatLlmModal = useCallback(async () => {
    const updated = await refreshLlmCredential();
    const stillMissing = isLlmCredentialMissing(updated);
    if (stillMissing && (llmModalMode === "intercept" || llmModalMode === "onboarding")) {
      setInterceptStillMissing(true);
      return;
    }
    if (llmModalMode === "intercept") {
      const pending = pendingChatSubmitRef.current;
      pendingChatSubmitRef.current = null;
      setInterceptStillMissing(false);
      setLlmModalMode("closed");
      if (pending) {
        try {
          await dispatchChatTurn(pending.input);
          pending.resolve();
        } catch (err) {
          pending.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
      return;
    }
    if (llmModalMode === "onboarding") {
      setInterceptStillMissing(false);
      setLlmModalMode("closed");
    }
  }, [refreshLlmCredential, llmModalMode, dispatchChatTurn]);

  const handleEditUserMessage = useCallback(
    async (messageId: string, nextContent: string) => {
      const trimmed = nextContent.trim();
      if (!trimmed) return;
      if (isStreaming) {
        handleCancel();
        await transport.waitForIdle();
        await Promise.resolve();
      }
      const idx = messages.findIndex((m) => m.id === messageId);
      if (idx !== -1) {
        setMessages(messages.slice(0, idx));
      }
      await handleSubmit({
        content: trimmed,
        metadata: {
          ...(mode === "plan" ? { mode: "plan" } : {}),
          replaceMessageId: "latest",
        },
      });
    },
    [handleCancel, handleSubmit, isStreaming, messages, mode, setMessages, transport],
  );

  const handleSelectSuggestion = useCallback(
    (text: string) => {
      void handleSubmit({ content: text });
    },
    [handleSubmit],
  );

  // R7-3「继续」：续跑必须由父代理发起（agent_send 带着父会话的上下文与
  // 预算），所以这里不是直接起一个游离的子代理，而是发一条让父代理续跑的
  // 用户消息。先问宿主确认可续——已关闭的子代理会让那一轮白跑。
  const [childActionError, setChildActionError] = useState<string | null>(null);
  const handleContinueChild = useCallback(
    async (childId: string, recordId: string) => {
      if (!hasHostBridge()) return;
      let hint = childId;
      try {
        const res = await getHostBridge()!.localBackend.request<{
          message?: string;
        }>({
          method: "POST",
          path: `/api/v2/children/${encodeURIComponent(recordId)}/resume?session=${encodeURIComponent(
            chatId,
          )}&child=${encodeURIComponent(childId)}`,
          body: {},
        });
        if (res?.message) hint = res.message;
      } catch (err) {
        // 409/404 的含义是「这个子代理不能再跑」：把原因说出来，别静默。
        setChildActionError(err instanceof Error ? err.message : String(err));
        return;
      }
      void handleSubmit({
        content: t(
          'Continue sub-agent {child} by calling agent_send with childId "{child}" and this message: {message}',
          { child: childId, message: hint },
        ),
      });
    },
    [chatId, handleSubmit],
  );

  // R7-3「停止」：协作取消，不需要回合。子代理保留上下文，之后仍可继续。
  const handleStopChild = useCallback(
    async (childId: string) => {
      if (!hasHostBridge()) return;
      try {
        await getHostBridge()!.localBackend.request({
          method: "POST",
          path: `/api/v2/children/${encodeURIComponent(
            `${chatId}:child:${childId}`,
          )}/stop?session=${encodeURIComponent(chatId)}&child=${encodeURIComponent(
            childId,
          )}`,
          body: {},
        });
      } catch (err) {
        setChildActionError(err instanceof Error ? err.message : String(err));
      }
    },
    [chatId],
  );

  // 远端回合结束时，优先发送用户在等待期间排队的内容。第一条启动新回合，
  // 其余条目进入 useChatStream 的本地队列；没有排队内容才重新水合历史。
  useEffect(() => {
    const nowActive = liveStream.active === true;
    if (wasLiveActiveRef.current && !nowActive) {
      const queued = remoteFollowUpsRef.current;
      if (queued.length > 0) {
        updateRemoteFollowUps(() => []);
        void (async () => {
          try {
            const response = await getHostBridge()?.localBackend.request<{
              messages?: ChatMessageWithMetadata[];
            }>({
              method: "GET",
              path: `/api/v2/chats/${encodeURIComponent(chatId)}/messages?limit=200`,
            });
            if (response?.messages) {
              setMessages(chronological(response.messages));
            }
          } catch {
            // 排队内容仍须发出；后续刷新会补齐刚结束的远端回复。
          }
          void handleSubmit({ content: queued[0] });
          for (const content of queued.slice(1)) {
            followUpUserMessage({ content });
          }
        })();
      } else {
        onBranchTick();
      }
    }
    wasLiveActiveRef.current = nowActive;
  }, [
    followUpUserMessage,
    chatId,
    handleSubmit,
    liveStream.active,
    onBranchTick,
    setMessages,
    updateRemoteFollowUps,
  ]);

  useEffect(() => {
    const bridge = getHostBridge();
    if (!bridge?.onSuggestedReplies) return;
    return bridge.onSuggestedReplies((payload) => {
      if (payload.chatId !== chatId) return;
      if (!Array.isArray(payload.suggestions) || payload.suggestions.length === 0) return;
      setSuggestedReplies({
        messageId: payload.messageId,
        suggestions: payload.suggestions,
      });
    });
  }, [chatId]);

  // 包槽位 fallback 发送通道（如文档包的单页修改在 sidecar 未就绪时把
  // 后端拼好的指令退回主聊天）：AgentLayout 持有发送器 ref，这里挂载时
  // 注册、卸载时注销，包面板经 sendChatMessage 调到当前注册的 handleSubmit。
  const { registerChatMessageSender } = ctx;
  useEffect(() => {
    registerChatMessageSender(handleSubmit);
    return () => registerChatMessageSender(null);
  }, [registerChatMessageSender, handleSubmit]);

  // W7-1「继续上次回复」：走 resume 通道续跑被中断的 turn——不追加用户
  // 消息，sidecar 回放 durable record 的投影作为循环种子。每轮重置项与
  // handleSubmit 相同；plan 模式标记沿用当前模式（与正常发送一致）。
  const handleContinueInterrupted = useCallback(() => {
    if (isStreaming) return;
    setInterrupted(false);
    pendingActionsRef.current = [];
    setCurrentTurnActions([]);
    pendingTimelineRef.current = [];
    setCurrentTurnTimeline([]);
    pendingChildrenRef.current = [];
    setCurrentTurnChildren([]);
    pendingTurnFilesRef.current = [];
    setCurrentTurnFiles([]);
    pendingTurnUsageRef.current = undefined;
    setCurrentTurnUsage(undefined);
    setCurrentRound(1);
    setRetryState(null);
    const started = Date.now();
    turnStartedAtRef.current = started;
    setCurrentTurnStartedAtMs(started);
    pendingDurationMessageIdRef.current = null;
    currentLlmSpeedRef.current = null;
    setCurrentLlmSpeed(undefined);
    const metadata = {
      ...(mode === "plan" ? { mode: "plan" as const } : {}),
      ...(execPolicy === "full" ? { execPolicy: "full" as const } : {}),
    };
    const prevTailMeta = tailLiveMetadataRef.current;
    const currentList = latestMessagesRef.current;
    const lastIdx = currentList.length - 1;
    const last = lastIdx >= 0 ? currentList[lastIdx] : undefined;
    if (last?.role === "assistant") {
      const existingMeta =
        (last as ChatMessageWithMetadata).messageMetadata ?? prevTailMeta;
      const isStreamErrorContent = (last.content || "").startsWith(
        "[stream error] ",
      );
      const stampedMeta = stampContinuedMetadataJson(
        existingMeta,
        isStreamErrorContent,
        new Date().toISOString(),
      );
      const metaToArchive = stampedMeta ?? prevTailMeta;
      const prevDbId = tailAssistantDbIdRef.current;
      if (metaToArchive) {
        setLiveMetadataByMessageId((prev) => ({
          ...prev,
          [last.id]: metaToArchive,
          ...(prevDbId ? { [prevDbId]: metaToArchive } : {}),
        }));
      }
      if (stampedMeta) {
        const nextMessages = currentList.slice();
        nextMessages[lastIdx] = {
          ...last,
          messageMetadata: stampedMeta,
        } as ChatMessage;
        latestMessagesRef.current = nextMessages;
        setMessages(nextMessages);
      }
    }
    setSuggestedReplies(null);
    setTailAssistantDbId(null);
    tailLiveMetadataRef.current = null;
    setTailLiveMetadata(null);
    return resumeTurn({
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    });
  }, [isStreaming, mode, execPolicy, resumeTurn, setMessages]);

  // W7-1「忽略」：仅本次挂载隐藏卡片，不写库——标记仍在，下次打开会再提示。
  const handleDismissInterrupted = useCallback(() => {
    setInterrupted(false);
  }, []);

  // 「新建对话」失败时的就地提示；点一次清一次。
  const [newChatError, setNewChatError] = useState<string | null>(null);

  /**
   * 失败卡片的按钮。和「继续上次回复」走同一条 resume 通道：sidecar 回放
   * durable record，已完成的工具调用不会再执行一遍——这正是失败后点
   * 「继续」想要的语义。本轮正在跑时按钮禁用（同一会话不能同时两轮）。
   */
  const failureAction = useCallback(
    (action: FailureAction) => {
      switch (action.kind) {
        case "retry":
          return {
            onClick: () => void handleContinueInterrupted(),
            disabled: isStreaming,
            busy: isStreaming,
            hint: isStreaming ? t("This chat is running. Continue when it finishes.") : undefined,
          };
        case "compact-and-retry":
          return hasHostBridge()
            ? {
                onClick: () => {
                  void compactChat(chatId)
                    .then(() => {
                      onBranchTick();
                      void handleContinueInterrupted();
                    })
                    .catch((err: unknown) =>
                      setNewChatError(err instanceof Error ? err.message : String(err)),
                    );
                },
                disabled: isStreaming,
                busy: isStreaming,
                hint: isStreaming
                  ? t("This chat is running. Continue when it finishes.")
                  : undefined,
              }
            : null;
        case "open-license-settings":
          return null;
        case "network-diagnostics":
          // 诊断区挂在设置页「通用」下（settingsChrome('diagnose') 控制显隐）。
          return settingsChrome("diagnose")
            ? { onClick: () => navigate("/settings") }
            : null;
        case "open-model-settings":
          return canConfigureLlm
            ? { onClick: () => openChatLlmSettings("onboarding") }
            : null;
        case "new-chat":
          // 同项目的空会话：对话过长时的新出路，而不是把用户丢回落地页再
          // 重选项目、重填输入。失败时提示并留在原地，不吞掉这次点击。
          return {
            onClick: () => {
              void ctx
                .createChat({
                  ...(chat?.projectId ? { projectId: chat.projectId } : {}),
                  ...(chat?.agentId ? { agentId: chat.agentId } : {}),
                })
                .then((id) => {
                  if (id) navigate(`/agent/${id}`);
                  else setNewChatError(t("Failed to create the chat. Please try again."));
                })
                .catch((err: unknown) =>
                  setNewChatError(err instanceof Error ? err.message : String(err)),
                );
            },
          };
      }
    },
    [
      chat?.agentId,
      chat?.projectId,
      chatId,
      canConfigureLlm,
      ctx,
      handleContinueInterrupted,
      isStreaming,
      navigate,
      onBranchTick,
      openChatLlmSettings,
    ],
  );

  // 轮中插队 + 失败兜底（W6-2）：streaming 期间 ⌘/Ctrl+Enter 优先注入运行中的
  // CoreLoop 回合；注入不了时 hook 按回合实况降级——仍在跑则排入待发队列
  // （'queued'，ChatInput 提示"已改为排队"），恰好已结束则作为新回合直发
  // （'sent'）。消息不会丢，ChatInput 对任何结果都清草稿。
  const handleSteer = useCallback(
    async (text: string) => {
      if (!remoteStreaming) return steerOrFollowUpUserMessage(text);
      const outcome = await steerRemote(text);
      if (outcome === "queued") {
        updateRemoteFollowUps((current) => [...current, text]);
      }
      return outcome;
    },
    [
      remoteStreaming,
      steerRemote,
      steerOrFollowUpUserMessage,
      updateRemoteFollowUps,
    ],
  );

  // follow-up 排队（W6-2）：streaming 期间 Enter 把文本排入待发队列，
  // 本轮结束后自动作为下一轮发出。与 ⌘/Ctrl+Enter 插队相对。
  const handleFollowUp = useCallback(
    (text: string) => {
      if (remoteStreaming) {
        updateRemoteFollowUps((current) => [...current, text]);
        return;
      }
      followUpUserMessage({ content: text });
    },
    [remoteStreaming, followUpUserMessage, updateRemoteFollowUps],
  );

  // 首页输入框接力：EmptyChatGate 建好 chat 并跳转后，首条消息暂存在
  // pending-first-message 里，这里挂载后自动发出——用户感知就是"首页输入
  // 即开聊"。take 取出即清 + ref 守卫，StrictMode 双跑 effect 不会重发。
  const pendingFirstSentRef = useRef(false);
  useEffect(() => {
    if (pendingFirstSentRef.current) return;
    const pending = takePendingFirstMessage(chatId);
    if (!pending) return;
    pendingFirstSentRef.current = true;
    const pendingModel =
      typeof pending.metadata?.model === "string" ? pending.metadata.model : null;
    const pendingConnection =
      typeof pending.metadata?.llmConnectionId === "string"
        ? pending.metadata.llmConnectionId
        : null;
    const pendingEffort =
      typeof pending.metadata?.reasoningEffort === "string"
        ? pending.metadata.reasoningEffort
        : null;
    if (pendingModel && pendingConnection) {
      chatModel.select({ connectionId: pendingConnection, model: pendingModel });
    }
    if (pendingEffort) setEffortOverride(pendingEffort);
    if (pending.metadata?.mode === "plan") {
      handleModeChange("plan");
    }
    void handleSubmit({
      content: pending.content,
      metadata: pending.metadata,
    });
  }, [chatId, handleSubmit, handleModeChange, chatModel.select, setEffortOverride]);

  // 当前会话执行计划：切回 Agent 模式并在原会话下发确认执行指令（完整复用探索上下文）。
  const handleExecutePlan = useCallback(() => {
    handleModeChange("agent");
    void handleSubmit({ content: t("Start executing the plan above.") });
  }, [handleModeChange, handleSubmit]);

  // 新对话执行计划（对标 Codex Clear context & implement）：
  // 继承当前项目与所选 Agent 创建全新会话，设为 Agent 模式，仅携带审批通过的计划正文开始执行。
  const handleExecutePlanInFreshChat = useCallback(
    async (planMarkdown: string) => {
      try {
        const newId = await ctx.createChat({
          ...(chat?.projectId && showProjectsChrome
            ? { projectId: chat.projectId }
            : {}),
          ...(ctx.selectedAgentId ? { agentId: ctx.selectedAgentId } : {}),
        });
        if (!newId) {
          setNewChatError(t("Failed to create the chat. Please try again."));
          return;
        }
        writeChatModeForSession(newId, "agent");
        const metadata = {
          ...(execPolicy === "full" ? { execPolicy: "full" as const } : {}),
          ...(ctx.selectedAgentId ? { agentId: ctx.selectedAgentId } : {}),
          ...(modelOverride ? { model: modelOverride } : {}),
          ...(connectionId ? { llmConnectionId: connectionId } : {}),
          ...(effortOverride ? { reasoningEffort: effortOverride } : {}),
        };
        setPendingFirstMessage({
          chatId: newId,
          content: `${t("Implement the following approved plan:")}\n\n${planMarkdown}`,
          metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
        });
        navigate(`/agent/${newId}`);
      } catch (err) {
        setNewChatError(err instanceof Error ? err.message : String(err));
      }
    },
    [
      ctx,
      chat?.projectId,
      showProjectsChrome,
      execPolicy,
      modelOverride,
      connectionId,
      effortOverride,
      navigate,
    ],
  );

  // 继续打磨计划：收起当前计划消息的操作栏（保持在 Plan 模式），聚焦输入框继续补充约束。
  const handleDismissPlan = useCallback(
    (messageId: string) => {
      dismissPlanMessage(chatId, messageId);
      setDismissedPlanVersion((v) => v + 1);
      requestAnimationFrame(() => {
        (document.querySelector('[data-testid="chat-input"]') as HTMLElement | null)?.focus();
      });
    },
    [chatId],
  );

  // 分享当前对话：截取整个聊天面板区域（含 header + 消息 + 输入框），
  // 由主进程 capturePage 后写入系统剪贴板，用户可直接粘贴到任何地方。
  const handleShare = useCallback(async (): Promise<boolean> => {
    if (!hasHostBridge()) return false;
    const bridge = getHostBridge()!;
    const panel = document.querySelector('.chat-panel-container');
    const rect = panel?.getBoundingClientRect();
    const result = await bridge.local?.captureScreenshot(
      rect && rect.width > 0 && rect.height > 0
        ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
        : undefined,
    );
    return result?.success === true;
  }, []);

  const handleSelectAgent = useCallback(
    (agentId: string) => {
      ctx.setSelectedAgentId(agentId);
    },
    [ctx],
  );

  // ── 把远端运行中的快照叠进渲染层 ────────────────────────────────────
  const remoteContent = remoteStreaming ? (liveStream.content ?? "") : null;
  const effectiveMessages = useMemo<ChatMessage[]>(() => {
    const hasMapped = Object.keys(liveMetadataByMessageId).length > 0;
    const base =
      !hasMapped && !tailLiveMetadata
        ? messages
        : messages.map((m, idx) => {
            const existingMeta = (m as ChatMessageWithMetadata).messageMetadata;
            const mapped =
              liveMetadataByMessageId[m.id] ??
              (idx === messages.length - 1 && m.role === "assistant"
                ? (tailLiveMetadata ?? undefined)
                : undefined);
            if (typeof existingMeta === "string" && existingMeta) {
              if (!mapped || !mapped.includes('"savedMemories"')) return m;
              try {
                const parsedMapped = JSON.parse(mapped) as {
                  savedMemories?: SavedMemoryNotice[];
                };
                if (
                  Array.isArray(parsedMapped.savedMemories) &&
                  parsedMapped.savedMemories.length > 0
                ) {
                  return {
                    ...m,
                    messageMetadata: mergeSavedMemoriesJson(
                      existingMeta,
                      parsedMapped.savedMemories,
                    ),
                  } as ChatMessage;
                }
              } catch {
                return m;
              }
              return m;
            }
            if (!mapped) return m;
            return { ...m, messageMetadata: mapped } as ChatMessage;
          });
    if (remoteContent === null) return base;
    return [
      ...base,
      {
        id: `live_${chatId}`,
        role: "assistant",
        content: remoteContent,
        createdAt: new Date().toISOString(),
      },
    ];
  }, [messages, liveMetadataByMessageId, tailLiveMetadata, remoteContent, chatId]);
  const effectiveIsStreaming = isStreaming || remoteStreaming;

  useEffect(() => {
    if (!chatId) return;
    window.dispatchEvent(
      new CustomEvent("chat:streaming-change", {
        detail: { chatId, isStreaming: effectiveIsStreaming },
      }),
    );
    return () => {
      // 切走不取消回合。正在流式时卸载不要把侧栏指示清掉，侧栏会轮询
      // live-stream，等回合结束后再摘。本页确认已结束时，下一次 effect
      // 会带 isStreaming:false。
      if (effectiveIsStreaming) return;
      window.dispatchEvent(
        new CustomEvent("chat:streaming-change", {
          detail: { chatId, isStreaming: false },
        }),
      );
    };
  }, [chatId, effectiveIsStreaming]);
  const effectiveCurrentTurnActions: ExecutedAction[] = remoteStreaming
    ? ((liveStream.executedActions as ExecutedAction[] | undefined) ?? [])
    : currentTurnActions;
  const effectiveCurrentTurnTimeline: TurnBlock[] | undefined = remoteStreaming
    ? (parseTurnBlocks(liveStream.timeline) ?? undefined)
    : currentTurnTimeline;
  const effectiveCurrentTurnChildren: ChildInfo[] = remoteStreaming
    ? foldOrchestrationChildEvents(
        (liveStream.children ?? []) as ReadonlyArray<Record<string, unknown>>,
      )
    : currentTurnChildren;

  let lastAssistantId: string | undefined;
  for (let i = effectiveMessages.length - 1; i >= 0; i -= 1) {
    if (effectiveMessages[i].role === "assistant") {
      lastAssistantId = effectiveMessages[i].id;
      break;
    }
  }
  const visibleSuggestedReplies =
    !effectiveIsStreaming &&
    !interrupted &&
    suggestedReplies &&
    (suggestedReplies.messageId === lastAssistantId ||
      suggestedReplies.messageId === tailAssistantDbId)
      ? suggestedReplies.suggestions
      : undefined;
  const visiblePendingFollowUps = [
    ...pendingFollowUps.map((message) => message.content),
    ...remoteFollowUps,
  ];
  const chatOutputs = useMemo(() => {
    const merged: TurnFile[] = [];
    for (const files of Object.values(turnFilesByMessageId)) merged.push(...files);
    merged.push(...currentTurnFiles);
    return merged;
  }, [turnFilesByMessageId, currentTurnFiles]);
  const handleRemovePendingFollowUp = (index: number) => {
    if (index < pendingFollowUps.length) {
      removeFollowUp(index);
      return;
    }
    const remoteIndex = index - pendingFollowUps.length;
    updateRemoteFollowUps((current) =>
      current.filter((_, itemIndex) => itemIndex !== remoteIndex),
    );
  };

  const actionablePlan = useMemo(() => {
    void dismissedPlanVersion;
    return resolveActionablePlan({
      chatId,
      messages: effectiveMessages,
      isStreaming: effectiveIsStreaming,
      interrupted,
      contextUsedPercent: planContextPercent,
    });
  }, [
    chatId,
    effectiveMessages,
    effectiveIsStreaming,
    interrupted,
    planContextPercent,
    dismissedPlanVersion,
  ]);

  useEffect(() => {
    if (!actionablePlan || !hasHostBridge()) {
      setPlanContextPercent(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const status = await getChatContextStatus(chatId);
        if (cancelled || !status) return;
        const maxTokens = status.maxContextTokens || 131_072;
        const pct = Math.max(
          0,
          Math.min(100, Math.round((status.estimatedTokens / maxTokens) * 100)),
        );
        setPlanContextPercent(pct);
      } catch {
        if (!cancelled) setPlanContextPercent(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [actionablePlan?.messageId, chatId]);

  const planActionContextValue = useMemo(
    () =>
      actionablePlan
        ? {
            actionable: actionablePlan,
            onExecuteInPlace: handleExecutePlan,
            onExecuteInFreshChat: (planMd: string) => {
              void handleExecutePlanInFreshChat(planMd);
            },
            onDismiss: handleDismissPlan,
          }
        : null,
    [
      actionablePlan,
      handleExecutePlan,
      handleExecutePlanInFreshChat,
      handleDismissPlan,
    ],
  );

  return (
    <PlanActionContext.Provider value={planActionContextValue}>
    <div className="flex h-full w-full flex-col">
      {hydrationError && (
        <div className="border-b border-agent-border bg-agent-muted/60 px-2.5 py-1 text-xs text-agent-destructive">
          {t("Failed to load chat history: {error}", { error: hydrationError })}
        </div>
      )}
      <LocalChatPanel
        chatId={chatId}
        preserveDraft
        messages={effectiveMessages}
        isStreaming={effectiveIsStreaming}
        onSubmit={handleSubmit}
        onCancel={handleCancel}
        onSteer={handleSteer}
        onFollowUp={handleFollowUp}
        pendingFollowUps={visiblePendingFollowUps}
        onRemoveFollowUp={handleRemovePendingFollowUp}
        className="flex-1"
        emptyHero
        onPickStarterFolder={showProjectsChrome && !chat?.projectId && getHostBridge()?.local?.selectDirectory ? async () => {
          // A directly opened chat may be outside the loaded sidebar page.
          if (!chat && (await getChatProjectContext(chatId)).project) return;
          const picked = await pickOrCreateProjectFromDirectory(projects, fetchProjects);
          if (picked) {
            await updateChatProject(chatId, picked.id);
            await ctx.refreshChats();
          }
        } : undefined}
        header={
          <ChatHeader
            chat={chat}
            onBranchSwitched={hasHostBridge() ? onBranchTick : undefined}
            onInspectTask={ctx.inspectTask}
            tasks={tasks}
            chatSlots={ctx.chatSlots}
            rightPanel={ctx.rightPanel}
            openPanelIds={ctx.openPanelIds}
            hiddenPanelCount={ctx.hiddenPanelCount}
            hiddenPanelTitle={ctx.hiddenPanelTitle}
            onOpenRightPanel={ctx.onOpenRightPanel}
            showProject={showProjectsChrome}
            project={chatProject}
            outputs={chatOutputs}
            onShare={hasHostBridge() ? handleShare : undefined}
            onChatChanged={ctx.refreshChats}
          />
        }
        onRegenerate={
          hasHostBridge()
            ? async (messageId) => {
                // 后端 regenerate 流跑完后桌面 store 已是新分支投影；
                // bump tick 重挂消息列表。
                await regenerateChatMessage(chatId, messageId);
                onBranchTick();
              }
            : undefined
        }
        onEditUserMessage={hasHostBridge() ? handleEditUserMessage : undefined}
        inputPlaceholder={t("Message the Agent, type / for skills and commands…")}
        agents={ctx.agents}
        chats={ctx.chats}
        currentAgent={agent}
        selectedAgentId={ctx.selectedAgentId}
        onSelectAgent={handleSelectAgent}
        executedActionsByMessageId={executedActionsByMessageId}
        currentTurnActions={effectiveCurrentTurnActions}
        timelineByMessageId={timelineByMessageId}
        currentTurnTimeline={effectiveCurrentTurnTimeline}
        currentTurnStartedAtMs={currentTurnStartedAtMs}
        durationByMessageId={durationByMessageId}
        currentLlmSpeed={currentLlmSpeed}
        llmSpeedByMessageId={llmSpeedByMessageId}
        turnFilesByMessageId={turnFilesByMessageId}
        currentTurnFiles={currentTurnFiles}
        turnUsageByMessageId={turnUsageByMessageId}
        currentTurnUsage={currentTurnUsage}
        currentTurnChildren={effectiveCurrentTurnChildren}
        orchestrationChildrenByMessageId={orchestrationChildrenByMessageId}
        currentRound={currentRound}
        retryState={retryState}
        failureAction={failureAction}
        interrupted={interrupted}
        onContinueInterrupted={handleContinueInterrupted}
        onDismissInterrupted={handleDismissInterrupted}
        finishedTasks={finishedTasks}
        onInspectTask={handleInspectTask}
        onDismissFinishedTask={dismissFinished}
        onContinueChild={handleContinueChild}
        onStopChild={handleStopChild}
        childActionError={childActionError}
        onDismissChildActionError={() => setChildActionError(null)}
        onShare={hasHostBridge() ? handleShare : undefined}
        suggestedReplies={visibleSuggestedReplies}
        onSelectSuggestion={handleSelectSuggestion}
        onOpenMemorySettings={handleOpenMemorySettings}
        onOpenSettings={
          canConfigureLlm ? () => openChatLlmSettings() : undefined
        }
        inputToolbarExtras={
          <div className="inline-flex min-w-0 items-center gap-1">
            <ModelPicker
              model={modelOverride}
              connectionId={connectionId}
              reasoningEffort={effortOverride}
              onSelectModel={(next) => { if (next == null) chatModel.select(null); }}
              onSelectConnectionModel={chatModel.select}
              onSelectEffort={setEffortOverride}
              missingCredential={missingLlmKey}
              onOpenSettings={canConfigureLlm ? openChatLlmSettings : undefined}
              disabled={isStreaming}
            />
            <ContextUsagePill
              chatId={chatId}
              messageCount={effectiveMessages.length}
              isStreaming={effectiveIsStreaming}
              liveCachedPromptTokens={currentTurnUsage?.cachedPromptTokens}
              onCompacted={() => onBranchTick()}
            />
          </div>
        }
        mode={mode}
        onModeChange={handleModeChange}
        execPolicy={hostToolChrome("local-fs") ? execPolicy : "workspace"}
        onExecPolicyChange={
          hostToolChrome("local-fs") ? handleExecPolicyChange : undefined
        }
        inputLeadingChrome={
          showProjectsChrome ? (
            <ChatProjectBadge
              chatId={chatId}
              project={chatProject}
              projects={projects}
              onProjectsChanged={fetchProjects}
              onChatProjectChanged={ctx.refreshChats}
            />
          ) : undefined
        }
        inputBanner={
          <>
            {effectiveMessages.length === 0 && !effectiveIsStreaming ? (
              <HomeOnboardingCard status={credentialStatus} modelOverride={modelOverride} loading={credentialLoading} missing={missingLlmKey}
                onOpenSetup={canConfigureLlm ? () => openChatLlmSettings("onboarding") : undefined}
                onNavigate={navigate} refreshAgents={ctx.refreshAgents} />
            ) : missingLlmKey ? (
              <LlmOnboardingCard
                variant="inline"
                onOpenSetup={() => openChatLlmSettings("onboarding")}
              />
            ) : null}
            {newChatError ? (
              <div
                role="status"
                data-testid="new-chat-error"
                className="mx-2.5 mb-1 flex items-center justify-between gap-2 rounded-agent-md border border-agent-destructive/20 bg-agent-destructive/10 px-2.5 py-1.5 text-xs text-agent-destructive"
              >
                <span>{newChatError}</span>
                <button
                  type="button"
                  onClick={() => setNewChatError(null)}
                  className="rounded px-1 hover:bg-agent-destructive/10"
                  aria-label={t("Dismiss")}
                >
                  ✕
                </button>
              </div>
            ) : null}
            {manualMemoryNotice ? (
              <div
                data-testid="manual-memory-notice"
                className="mb-1 flex items-center justify-between gap-2 rounded-agent-md border border-agent-border/60 bg-agent-muted/40 px-2.5 py-1.5"
              >
                <MemorySaveNoticeBar
                  refinementId={manualMemoryNotice.refinementId}
                  scope={manualMemoryNotice.scope}
                  summary={manualMemoryNotice.summary}
                  chatId={chatId}
                  workspaceId={
                    manualMemoryNotice.scope === "workspace"
                      ? manualMemoryNotice.scopeId
                      : undefined
                  }
                  onEdit={() =>
                    handleOpenMemorySettings({
                      scope: manualMemoryNotice.scope,
                      scopeId: manualMemoryNotice.scopeId,
                    })
                  }
                />
                <button
                  type="button"
                  onClick={() => setManualMemoryNotice(null)}
                  className="rounded px-1 text-xs text-agent-muted-foreground hover:text-agent-foreground"
                  aria-label={t("Dismiss")}
                >
                  ✕
                </button>
              </div>
            ) : null}
            <GoalLoopStatusBar
              chatId={chatId}
              goal={goal}
              loops={loops}
              onChanged={() => {
                void refreshGoal();
                void refreshLoops();
              }}
            />
            {/* W6-5 项目信任门控：项目含规则文件但未信任时提示授权。 */}
            {showProjectsChrome ? (
            <ProjectTrustBanner
              chatId={chatId}
              project={chatProject}
              onTrustChanged={fetchProjects}
            />
            ) : null}
          </>
        }
        homeFooter={
          <HomeFooterSlot
            missing={missingLlmKey}
            loading={credentialLoading}
            onCapabilitiesChanged={async () => {
              await Promise.all([
                ctx.refreshAgents(),
                refreshSlashSources({ afterImport: true }),
              ]);
            }}
            onChatsChanged={ctx.refreshChats}
            onNavigate={navigate}
          />
        }
      />
      {canConfigureLlm && (
        <LocalLlmSettingsModal
          open={llmModalMode !== "closed"}
          title={llmModalMode === "onboarding" ? t("Set up model service") : undefined}
          onClose={handleCloseChatLlmModal}
          onSaved={handleSavedChatLlmModal}
          initialConnectionId={llmModalMode === "manual" ? undefined : (connectionId ?? "default")}
          focusKey={llmModalMode === "onboarding" || llmModalMode === "intercept"}
          collapseAdvanced={
            llmModalMode === "onboarding" || llmModalMode === "intercept"
          }
          notice={renderLlmModalNotice(llmModalMode, interceptStillMissing)}
        />
      )}
      {/* W4-1 审批弹窗挂在 AgentLayout（回合不因页面切换而暂停，
          模态必须跨路由可渲染）。 */}
    </div>
    </PlanActionContext.Provider>
  );
}

/**
 * 无 chatId 的落地页 —— workbuddy 式首页：居中一个完整的 ChatInput，
 * 输入即开聊。提交时 createChat → 暂存首条消息 → navigate 到新对话，
 * AgentChatView 挂载后自动把这条消息发出去（见 pending-first-message）。
 * 侧栏「新对话」只打开本页，不预先落库；没有发出去的内容不会出现在会话列表。
 *
 * ChatInput 是纯 props 驱动组件（无 ChatPanel context 依赖），这里独立
 * 渲染一份，agent 选择 / 模型选择 / plan 模式 / @ 引用 / 文件附加全部
 * 可用——与对话内输入框能力对齐。agent 选择只改 selectedAgentId（还没有
 * chat 可绑）；模型覆盖随 pending-first-message metadata 交给新对话。
 */
function EmptyChatGate() {
  const ctx = useOutletContext<AgentOutletContext>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const projectIdFromUrl = searchParams.get("projectId");
  const [inputValue, setInputValueState] = useState(() => getChatDraft(null));
  const setInputValue = useCallback((next: string | ((prev: string) => string)) => {
    setInputValueState((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      setChatDraft(null, resolved);
      return resolved;
    });
  }, []);
  const [files, setFiles] = useState<AttachmentFile[]>([]);
  const [mentionReferences, setMentionReferences] = useState<
    MentionReference[]
  >([]);
  const [mode, setMode] = useState<ChatMode>(() => clampWebChatMode("agent"));
  const [execPolicy, setExecPolicy] = useState<ExecPolicy>(readStoredExecPolicy);
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [homeMemoryNotice, setHomeMemoryNotice] = useState<SavedMemoryNotice | null>(null);
  const canConfigureLlm = hasHostBridge() && settingsChrome("llm");
  const homeModel = useChatModelSelection(canConfigureLlm);
  const modelOverride = homeModel.selection?.model ?? null;
  const connectionId = homeModel.selection?.connectionId ?? null;
  useEffect(() => {
    notifyActiveLlmConnection(connectionId);
    return () => notifyActiveLlmConnection(null);
  }, [connectionId]);
  const effortOverride = homeModel.effort;
  const setEffortOverride = homeModel.setEffort;
  const {
    status: credentialStatus,
    loading: credentialLoading,
    missing: missingLlmKey,
    refresh: refreshLlmCredential,
  } = useLlmCredentialStatus(canConfigureLlm, connectionId ?? undefined);
  const [llmModalMode, setLlmModalMode] = useState<LlmModalOpenMode>("closed");
  const [interceptStillMissing, setInterceptStillMissing] = useState(false);
  const pendingHomePromptRef = useRef<{
    rawText: string;
    overrideMode?: ChatMode;
  } | null>(null);
  const inputRef = useRef<ChatInputHandle>(null);

  const openHomeLlmSettings = useCallback(
    (preferredMode?: "manual" | "onboarding") => {
      setInterceptStillMissing(false);
      setLlmModalMode(preferredMode ?? (missingLlmKey ? "onboarding" : "manual"));
    },
    [missingLlmKey],
  );

  // 落地页项目选择：还没有 chat 可绑，选中的 projectId 在首次提交
  // createChat 时一并传入。侧栏项目组「+」会带 ?projectId= 预选。
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    projectIdFromUrl,
  );
  useEffect(() => {
    setSelectedProjectId(projectIdFromUrl);
  }, [projectIdFromUrl]);
  const showProjectsChrome = hostToolChrome("projects");
  const { projects, refresh: fetchProjects } = useProjects();

  useEffect(() => {
    inputRef.current?.focusAtEnd();
  }, []);

  const selectedAgent =
    ctx.agents.find((a) => a.id === ctx.selectedAgentId) ??
    ctx.agents.find((a) => a.id === pickDefaultAgentId(ctx.agents)) ??
    ctx.agents[0] ??
    null;

  const handleModeChange = useCallback((next: ChatMode) => {
    setMode(clampWebChatMode(next));
  }, []);

  const handleExecPolicyChange = useCallback((next: ExecPolicy) => {
    setExecPolicy(next);
    persistExecPolicy(next);
  }, []);

  const handleSelectAgent = useCallback(
    (agentId: string) => {
      ctx.setSelectedAgentId(agentId);
    },
    [ctx],
  );

  const submitPrompt = useCallback(
    async (
      rawText: string,
      overrideMode?: ChatMode,
      options?: { skipCredentialCheck?: boolean },
    ) => {
      if (isCreating) return;
      let trimmed = rawText.trim();
      const memoryCmd = !overrideMode && trimmed ? parseMemorySlashCommand(trimmed) : null;
      if (memoryCmd) {
        const selectedProject =
          selectedProjectId && showProjectsChrome
            ? projects.find((p) => p.id === selectedProjectId) ?? null
            : null;
        if (memoryCmd.kind === "open-settings") {
          setInputValue("");
          navigate(
            buildMemorySettingsUrl(
              selectedProject
                ? { scope: "workspace", scopeId: selectedProject.folderPath }
                : { scope: "user", scopeId: "default" },
            ),
          );
          return;
        }
        if (memoryCmd.kind === "missing-content") {
          setCreateError(t("Usage: /refine <preference or project rule to remember>"));
          return;
        }
        if (hasHostBridge()) {
          const scope = selectedProject ? ("workspace" as const) : ("user" as const);
          const scopeId = selectedProject?.folderPath ?? "default";
          try {
            const res = await proposeMemoryRefinement({
              scope,
              ...(selectedProject ? { scopeId: selectedProject.folderPath } : {}),
              chatId: "home_slash",
              turnId: `slash_${Date.now()}`,
              content: memoryCmd.content,
            });
            if (res.accepted && res.meta) {
              setCreateError(null);
              setInputValue("");
              setHomeMemoryNotice({
                refinementId: res.meta.id,
                scope: res.meta.scope,
                scopeId,
                summary: memoryCmd.content.slice(0, 72),
              });
            } else {
              setCreateError(
                t("This memory rule was previously withdrawn or conflicts with manual edits."),
              );
            }
          } catch (err) {
            setCreateError(err instanceof Error ? err.message : String(err));
          }
        }
        return;
      }
      let effectiveMode = overrideMode ?? mode;
      const slashCmd = !overrideMode && trimmed ? parseModeSlashCommand(trimmed) : null;
      if (slashCmd) {
        effectiveMode = clampWebChatMode(slashCmd.targetMode);
        setMode(effectiveMode);
        if (!slashCmd.remainder && files.length === 0) {
          setInputValue("");
          return;
        }
        trimmed = slashCmd.remainder;
      }
      if (!trimmed && files.length === 0) return;
      if (canConfigureLlm && !options?.skipCredentialCheck && missingLlmKey) {
        pendingHomePromptRef.current = { rawText, overrideMode };
        setInterceptStillMissing(false);
        setLlmModalMode("intercept");
        return;
      }
      trackBehavior('composer_send', {
        empty: false,
        home: true,
        mode: effectiveMode === 'plan' ? 'plan' : 'agent',
        execPolicy,
        length: trimmed.length,
      });

      const mentionedAgentIds = mentionReferences
        .filter((ref) => ref.type === "agent")
        .map((ref) => ref.id);
      const referencedChatIds = mentionReferences
        .filter((ref) => ref.type === "chat")
        .map((ref) => ref.id);
      // 文件路径引用与图像元数据在会话建好、附件落盘之后再装配（见下）——
      // 落地页提交时还没有 chatId，不能像旧代码那样直接用 `f.path`（浏览器
      // 模式下它是空串，会把一条空引用写进正文，模型以为收到了文件却读不到）。
      const baseMetadata = {
        ...(effectiveMode === "plan" ? { mode: "plan" as const } : {}),
        ...(execPolicy === "full" ? { execPolicy: "full" as const } : {}),
        ...(ctx.selectedAgentId ? { agentId: ctx.selectedAgentId } : {}),
        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
        ...(referencedChatIds.length > 0 ? { referencedChatIds } : {}),
        ...(modelOverride ? { model: modelOverride } : {}),
        ...(connectionId ? { llmConnectionId: connectionId } : {}),
        ...(effortOverride ? { reasoningEffort: effortOverride } : {}),
      };

      setIsCreating(true);
      setCreateError(null);
      try {
        const id = await ctx.createChat({
          ...(selectedProjectId && showProjectsChrome ? { projectId: selectedProjectId } : {}),
          ...(ctx.selectedAgentId ? { agentId: ctx.selectedAgentId } : {}),
        });
        if (!id) throw new Error(t("Failed to create the chat. Please try again."));
        // 会话已建，把附件落进会话空间（与 LocalChatPanel 同一套语义）：
        // 所有文件都写落盘路径引用（agent 用 local_read_file 读回）；仅图片
        // 额外进 metadata.images 走多模态，非图片文件不会被图片逻辑吞掉。
        const { files: resolvedFiles, failures } = await saveChatAttachments(id, files);
        if (failures.length > 0) {
          // 落地页一旦跳转就没法让用户重试了，所以这里宁可中止本次发送：
          // 删掉刚建的空会话，保留输入框（含失败文件），把原因显示出来。
          await ctx.deleteChat(id);
          setCreateError(formatAttachmentFailures(failures));
          setIsCreating(false);
          return;
        }

        const content = appendAttachmentRefs(trimmed, resolvedFiles);
        const imageAttachments = collectImageAttachments(resolvedFiles);
        const metadata = {
          ...baseMetadata,
          ...(imageAttachments.length > 0 ? { images: imageAttachments } : {}),
        };

        writeChatModeForSession(id, effectiveMode);
        clearChatDraft(null);
        setPendingFirstMessage({
          chatId: id,
          content,
          metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
        });
        navigate(`/agent/${id}`);
        // 跳转成功后组件即卸载，不用清 isCreating；失败才恢复可交互。
      } catch (err) {
        setCreateError(err instanceof Error ? err.message : String(err));
        setIsCreating(false);
      }
    },
    [
      inputValue,
      files,
      mentionReferences,
      mode,
      execPolicy,
      modelOverride,
      connectionId,
      effortOverride,
      isCreating,
      selectedProjectId,
      showProjectsChrome,
      projects,
      setInputValue,
      ctx,
      navigate,
      canConfigureLlm,
      missingLlmKey,
    ],
  );

  const handleCloseHomeLlmModal = useCallback(() => {
    pendingHomePromptRef.current = null;
    setInterceptStillMissing(false);
    setLlmModalMode("closed");
  }, []);

  const handleSavedHomeLlmModal = useCallback(async () => {
    const updated = await refreshLlmCredential();
    const stillMissing = isLlmCredentialMissing(updated);
    if (stillMissing && (llmModalMode === "intercept" || llmModalMode === "onboarding")) {
      setInterceptStillMissing(true);
      return;
    }
    if (llmModalMode === "intercept") {
      const pending = pendingHomePromptRef.current;
      pendingHomePromptRef.current = null;
      setInterceptStillMissing(false);
      setLlmModalMode("closed");
      if (pending) {
        void submitPrompt(pending.rawText, pending.overrideMode, {
          skipCredentialCheck: true,
        });
      }
      return;
    }
    if (llmModalMode === "onboarding") {
      setInterceptStillMissing(false);
      setLlmModalMode("closed");
      requestAnimationFrame(() => {
        inputRef.current?.focusAtEnd();
      });
    }
  }, [refreshLlmCredential, llmModalMode, submitPrompt]);

  const handleSubmit = useCallback(async () => {
    await submitPrompt(inputValue);
  }, [submitPrompt, inputValue]);

  const macChrome = useMacWindowChrome();

  const homeBody = (
    <div
      className={`flex ${macChrome.enabled ? "min-h-0 flex-1" : "h-full"} w-full flex-col items-center overflow-y-auto p-3 sm:p-5`}
      data-testid="empty-chat-home"
    >
      <div className="my-auto flex w-full max-w-3xl flex-col items-center gap-4">
        <EmptyChatHero />
        <div className="w-full">
          {homeMemoryNotice ? (
            <div
              data-testid="manual-memory-notice"
              className="mx-2.5 mb-1.5 flex items-center justify-between gap-2 rounded-agent-md border border-agent-border/60 bg-agent-muted/40 px-2.5 py-1.5"
            >
              <MemorySaveNoticeBar
                refinementId={homeMemoryNotice.refinementId}
                scope={homeMemoryNotice.scope}
                summary={homeMemoryNotice.summary}
                chatId="home_slash"
                workspaceId={
                  homeMemoryNotice.scope === "workspace"
                    ? homeMemoryNotice.scopeId
                    : undefined
                }
                onEdit={() =>
                  navigate(
                    buildMemorySettingsUrl({
                      scope: homeMemoryNotice.scope,
                      scopeId: homeMemoryNotice.scopeId,
                    }),
                  )
                }
              />
              <button
                type="button"
                onClick={() => setHomeMemoryNotice(null)}
                className="rounded px-1 text-xs text-agent-muted-foreground hover:text-agent-foreground"
                aria-label={t("Dismiss")}
              >
                ✕
              </button>
            </div>
          ) : null}
          <HomeOnboardingCard status={credentialStatus} modelOverride={modelOverride} loading={credentialLoading} missing={missingLlmKey}
            onOpenSetup={canConfigureLlm ? () => openHomeLlmSettings("onboarding") : undefined}
            onNavigate={navigate} refreshAgents={ctx.refreshAgents} />
          <ChatInput
            ref={inputRef}
            value={inputValue}
            onChange={setInputValue}
            onSubmit={handleSubmit}
            disabled={!hasHostBridge() || isCreating}
            placeholder={
              mode === "plan"
                ? t("Describe your goal. The Agent will make a plan first…")
                : t("Ask anything, type / for skills and commands…")
            }
            layoutVariant="hero"
            currentAgent={selectedAgent}
            agents={ctx.agents}
            chats={ctx.chats}
            selectedAgentId={ctx.selectedAgentId}
            onSelectAgent={handleSelectAgent}
            onOpenSettings={
              canConfigureLlm ? () => openHomeLlmSettings() : undefined
            }
            toolbarTrailing={
              <ModelPicker
                model={modelOverride}
                connectionId={connectionId}
                reasoningEffort={effortOverride}
                onSelectModel={(next) => { if (next == null) homeModel.select(null); }}
                onSelectConnectionModel={homeModel.select}
                onSelectEffort={setEffortOverride}
                missingCredential={missingLlmKey}
                onOpenSettings={canConfigureLlm ? openHomeLlmSettings : undefined}
                disabled={!hasHostBridge() || isCreating}
              />
            }
            leadingChrome={
              hasHostBridge() && showProjectsChrome ? (
                <ProjectPickerButton
                  projects={projects}
                  value={selectedProjectId}
                  onChange={setSelectedProjectId}
                  onProjectsChanged={fetchProjects}
                />
              ) : undefined
            }
            mode={mode}
            onModeChange={handleModeChange}
            execPolicy={hostToolChrome("local-fs") ? execPolicy : "workspace"}
            onExecPolicyChange={
              hostToolChrome("local-fs") ? handleExecPolicyChange : undefined
            }
            files={files}
            onFilesChange={setFiles}
            onMentionReferencesChange={setMentionReferences}
          />
        </div>
        <HomeStarterGrid
          inputRef={inputRef}
          setInputValue={setInputValue}
          agents={ctx.agents}
          onSelectAgent={handleSelectAgent}
          onModeChange={handleModeChange}
          onPickProjectFolder={showProjectsChrome && !selectedProjectId ? async () => {
            const picked = await pickOrCreateProjectFromDirectory(projects, fetchProjects);
            if (picked) setSelectedProjectId(picked.id);
          } : undefined}
          onDemoSubmit={submitPrompt}
          disabled={isCreating}
        />
        {isCreating && (
          <p className="text-xs text-agent-muted-foreground">
            {t("Creating chat…")}
          </p>
        )}
        {createError && (
          <p className="text-xs text-agent-destructive" role="alert">
            {createError}
          </p>
        )}
        {!hasHostBridge() && (
          <p className="text-xs text-agent-destructive">
            {t(
              "Browser preview mode: no host bridge, so the chat list and streaming responses are unavailable.",
            )}
          </p>
        )}
      </div>
      <HomeFooterSlot
        missing={missingLlmKey}
        loading={credentialLoading}
        onCapabilitiesChanged={async () => {
          await Promise.all([
            ctx.refreshAgents(),
            refreshSlashSources({ afterImport: true }),
          ]);
        }}
        onChatsChanged={ctx.refreshChats}
        onNavigate={navigate}
      />
      {canConfigureLlm && (
        <LocalLlmSettingsModal
          open={llmModalMode !== "closed"}
          title={llmModalMode === "onboarding" ? t("Set up model service") : undefined}
          onClose={handleCloseHomeLlmModal}
          onSaved={handleSavedHomeLlmModal}
          initialConnectionId={llmModalMode === "manual" ? undefined : (connectionId ?? "default")}
          focusKey={llmModalMode === "onboarding" || llmModalMode === "intercept"}
          collapseAdvanced={
            llmModalMode === "onboarding" || llmModalMode === "intercept"
          }
          notice={renderLlmModalNotice(llmModalMode, interceptStillMissing)}
        />
      )}
    </div>
  );

  if (!macChrome.customTitlebar) {
    return homeBody;
  }

  return (
    <div className="flex h-full w-full flex-col">
      <div
        data-tauri-drag-region="deep"
        data-testid="mac-home-titlebar"
        style={{
          minHeight: `${macChrome.titlebarHeightPx}px`,
          paddingLeft:
            macChrome.enabled && macChrome.collapsedToolbar && !macChrome.fullscreen
              ? `${macChrome.trafficLightClearancePx}px`
              : undefined,
          paddingRight:
            macChrome.mainHeaderRightClearancePx > 0
              ? `${macChrome.mainHeaderRightClearancePx}px`
              : undefined,
        }}
        className="flex w-full shrink-0 select-none items-center px-2.5"
      >
        {macChrome.collapsedToolbar}
      </div>
      {homeBody}
    </div>
  );
}

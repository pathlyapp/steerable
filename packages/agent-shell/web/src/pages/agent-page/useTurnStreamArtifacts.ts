import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatMessage, SSEEvent } from "@steerable/agent-protocol";
import type { ExecutedAction } from "@/components/chat/ExecutedActionsCard";
import type { ChildInfo } from "@/components/chat/OrchestrationChildrenCard";
import { applyChildEvent } from "@/components/chat/orchestration-children-model";
import {
  parseLlmSpeedPayload,
  type LlmSpeedSnapshot,
} from "@/components/chat/process-status";
import type { RetryState } from "@/components/chat/RetryStatus";
import type { SuggestedRepliesState } from "@/components/chat/suggested-replies-model";
import { parseTurnFiles, type TurnFile } from "@/components/chat/turn-files";
import { parseTurnBlocks, type TurnBlock } from "@/components/chat/turn-timeline";
import { parseTurnUsage, type TurnUsage } from "@/components/chat/turn-usage";
import type { SavedMemoryNotice } from "@/lib/local-api";
import {
  mergeSavedMemoriesJson,
  stampContinuedMetadataJson,
  type ChatMessageWithMetadata,
} from "./persisted-hydration";

export interface InitialTurnArtifacts {
  initialMessages: ChatMessage[];
  initialExecutedActions: Record<string, ExecutedAction[]>;
  initialTimelines: Record<string, TurnBlock[]>;
  initialDurations: Record<string, number>;
  initialTurnFiles: Record<string, TurnFile[]>;
  initialTurnUsage: Record<string, TurnUsage>;
  initialOrchestrationChildren: Record<string, ChildInfo[]>;
  initialSuggestedReplies: SuggestedRepliesState | null;
}

/**
 * Owns per-turn streaming state and reconciles queued artifacts onto the
 * backend database `messageId` when `message_id` arrives at stream end.
 *
 * While a turn is streaming, `useChatStream` assigns a placeholder id to the
 * assistant message, so live panels read `currentTurn*`. On `message_id`,
 * queued values are archived into `*ByMessageId[messageId]` while keeping
 * `currentTurn*` populated until the next user submission or resume.
 */
export function useTurnStreamArtifacts({
  initialMessages,
  initialExecutedActions,
  initialTimelines,
  initialDurations,
  initialTurnFiles,
  initialTurnUsage,
  initialOrchestrationChildren,
  initialSuggestedReplies,
}: InitialTurnArtifacts) {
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
  const [turnFilesByMessageId, setTurnFilesByMessageId] = useState<
    Record<string, TurnFile[]>
  >(initialTurnFiles);
  const [currentTurnFiles, setCurrentTurnFiles] = useState<TurnFile[]>([]);
  const pendingTurnFilesRef = useRef<TurnFile[]>([]);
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
  const [currentTurnChildren, setCurrentTurnChildren] = useState<ChildInfo[]>([]);
  const [orchestrationChildrenByMessageId, setOrchestrationChildrenByMessageId] =
    useState<Record<string, ChildInfo[]>>(initialOrchestrationChildren);
  const pendingChildrenRef = useRef<ChildInfo[]>([]);
  const pendingChildSpawnsRef = useRef<Map<string, number>>(new Map());
  const [currentRound, setCurrentRound] = useState(1);
  const [retryState, setRetryState] = useState<RetryState | null>(null);
  const pendingActionsRef = useRef<ExecutedAction[]>([]);
  const wasStreamingRef = useRef(false);
  const [suggestedReplies, setSuggestedReplies] =
    useState<SuggestedRepliesState | null>(initialSuggestedReplies);
  const [tailAssistantDbId, setTailAssistantDbId] = useState<string | null>(
    initialSuggestedReplies?.messageId ?? null,
  );
  const tailAssistantDbIdRef = useRef<string | null>(tailAssistantDbId);
  tailAssistantDbIdRef.current = tailAssistantDbId;

  const [liveMetadataByMessageId, setLiveMetadataByMessageId] = useState<
    Record<string, string>
  >({});
  const [tailLiveMetadata, setTailLiveMetadata] = useState<string | null>(null);
  const tailLiveMetadataRef = useRef<string | null>(null);
  const latestMessagesRef = useRef<ChatMessage[]>(initialMessages ?? []);

  const handleUnknownEvent = useCallback((event: SSEEvent) => {
    if (event.type !== "agent") return;
    const payload = event.payload as Record<string, unknown> | undefined;
    if (event.event === "executed_actions") {
      const actions = payload?.actions as ExecutedAction[] | undefined;
      if (Array.isArray(actions)) {
        // The backend emits the full accumulated list per round; replace in place.
        pendingActionsRef.current = actions;
        setCurrentTurnActions(actions);
      }
      return;
    }
    if (event.event === "turn_timeline") {
      const blocks = parseTurnBlocks(payload?.blocks);
      if (blocks) {
        pendingTimelineRef.current = blocks;
        setCurrentTurnTimeline(blocks);
      }
      return;
    }
    if (event.event === "llm_speed") {
      const snap = parseLlmSpeedPayload(payload);
      if (!snap) return;
      currentLlmSpeedRef.current = snap;
      setCurrentLlmSpeed(snap);
      return;
    }
    if (event.event === "turn_files") {
      const files = parseTurnFiles(payload?.files);
      if (files) {
        pendingTurnFilesRef.current = files;
        setCurrentTurnFiles(files);
      }
      return;
    }
    if (event.event === "turn_usage") {
      const usage = parseTurnUsage(payload?.usage);
      if (usage) {
        pendingTurnUsageRef.current = usage;
        setCurrentTurnUsage(usage);
      }
      return;
    }
    if (event.event === "round_end") {
      // Skip cancelled completion signals from user stop or window teardown.
      if (payload?.status === "cancelled") return;
      setCurrentRound((r) => r + 1);
      setRetryState(null);
      return;
    }
    if (event.event === "turn_retry") {
      const delayMs =
        typeof payload?.delayMs === "number" ? payload.delayMs : undefined;
      const reason =
        typeof payload?.reason === "string" && payload.reason
          ? payload.reason
          : undefined;
      const retryIndex =
        typeof payload?.retryIndex === "number" ? payload.retryIndex : undefined;
      setRetryState((prev) => ({
        startedAt: prev?.startedAt ?? Date.now(),
        ...(delayMs !== undefined ? { delayMs } : {}),
        ...(reason ? { reason } : {}),
        ...(retryIndex !== undefined ? { retryIndex } : {}),
      }));
      return;
    }
    if (event.event === "orchestration_child") {
      const childId =
        typeof payload?.childId === "string" ? payload.childId : undefined;
      const kind = typeof payload?.kind === "string" ? payload.kind : undefined;
      if (!childId || !kind || !payload) return;
      pendingChildrenRef.current = applyChildEvent(
        pendingChildrenRef.current,
        payload,
        pendingChildSpawnsRef.current,
      );
      setCurrentTurnChildren(pendingChildrenRef.current);
      return;
    }
    if (event.event === "message_id") {
      const messageId =
        typeof payload?.messageId === "string" ? payload.messageId : undefined;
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
      const persistedMetadata = payload?.messageMetadata;
      if (typeof persistedMetadata === "string" && persistedMetadata) {
        tailLiveMetadataRef.current = persistedMetadata;
        setTailLiveMetadata(persistedMetadata);
        setLiveMetadataByMessageId((prev) => ({
          ...prev,
          [messageId]: persistedMetadata,
        }));
      }
    }
  }, []);

  const resetTailLiveMetadata = useCallback(() => {
    tailLiveMetadataRef.current = null;
    setTailLiveMetadata(null);
  }, []);

  const resetTurnCounters = useCallback(() => {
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
  }, []);

  const resetTurnForSend = useCallback(() => {
    resetTurnCounters();
    pendingChildSpawnsRef.current = new Map();
    setSuggestedReplies(null);
    setTailAssistantDbId(null);
    const prevTailMeta = tailLiveMetadataRef.current;
    if (prevTailMeta) {
      const last =
        latestMessagesRef.current[latestMessagesRef.current.length - 1];
      if (last?.role === "assistant") {
        setLiveMetadataByMessageId((prev) => ({
          ...prev,
          [last.id]: prevTailMeta,
        }));
      }
    }
    tailLiveMetadataRef.current = null;
    setTailLiveMetadata(null);
  }, [resetTurnCounters]);

  const prepareTurnForResume = useCallback(
    (setMessages: (messages: ChatMessage[]) => void) => {
      resetTurnCounters();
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
    },
    [resetTurnCounters],
  );

  const applyMemorySavedEvent = useCallback(
    (
      targetId: string,
      incoming: SavedMemoryNotice[],
      setMessages: (messages: ChatMessage[]) => void,
    ) => {
      const isTail = targetId === tailAssistantDbIdRef.current;
      if (isTail) {
        const mergedTail = mergeSavedMemoriesJson(
          tailLiveMetadataRef.current,
          incoming,
        );
        tailLiveMetadataRef.current = mergedTail;
        setTailLiveMetadata(mergedTail);
      }
      setLiveMetadataByMessageId((prev) => {
        const next = {
          ...prev,
          [targetId]: mergeSavedMemoriesJson(prev[targetId], incoming),
        };
        if (isTail) {
          const last =
            latestMessagesRef.current[latestMessagesRef.current.length - 1];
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
    },
    [],
  );

  return {
    executedActionsByMessageId,
    currentTurnActions,
    timelineByMessageId,
    currentTurnTimeline,
    durationByMessageId,
    setDurationByMessageId,
    turnFilesByMessageId,
    currentTurnFiles,
    turnUsageByMessageId,
    currentTurnUsage,
    turnStartedAtRef,
    currentTurnStartedAtMs,
    pendingDurationMessageIdRef,
    currentLlmSpeed,
    setCurrentLlmSpeed,
    currentLlmSpeedRef,
    llmSpeedByMessageId,
    setLlmSpeedByMessageId,
    currentTurnChildren,
    orchestrationChildrenByMessageId,
    currentRound,
    retryState,
    wasStreamingRef,
    suggestedReplies,
    setSuggestedReplies,
    tailAssistantDbId,
    liveMetadataByMessageId,
    tailLiveMetadata,
    latestMessagesRef,
    handleUnknownEvent,
    resetTailLiveMetadata,
    resetTurnForSend,
    prepareTurnForResume,
    applyMemorySavedEvent,
  };
}

export type TurnStreamArtifacts = ReturnType<typeof useTurnStreamArtifacts>;

/**
 * Freeze wall-clock elapsed duration and LLM speed metrics onto both the
 * placeholder assistant message id and the database message id when streaming
 * finishes so collapsed summary headers show elapsed work before reload.
 */
export function useFreezeTurnMetricsOnStreamEnd(
  isStreaming: boolean,
  messages: ChatMessage[],
  artifacts: Pick<
    TurnStreamArtifacts,
    | "wasStreamingRef"
    | "turnStartedAtRef"
    | "pendingDurationMessageIdRef"
    | "setDurationByMessageId"
    | "currentLlmSpeedRef"
    | "setCurrentLlmSpeed"
    | "setLlmSpeedByMessageId"
  >,
) {
  const {
    wasStreamingRef,
    turnStartedAtRef,
    pendingDurationMessageIdRef,
    setDurationByMessageId,
    currentLlmSpeedRef,
    setCurrentLlmSpeed,
    setLlmSpeedByMessageId,
  } = artifacts;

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
  }, [
    isStreaming,
    messages,
    wasStreamingRef,
    turnStartedAtRef,
    pendingDurationMessageIdRef,
    setDurationByMessageId,
    currentLlmSpeedRef,
    setCurrentLlmSpeed,
    setLlmSpeedByMessageId,
  ]);
}

export function buildEffectiveMessages(
  messages: ChatMessage[],
  liveMetadataByMessageId: Record<string, string>,
  tailLiveMetadata: string | null,
  remoteContent: string | null,
  chatId: string,
): ChatMessage[] {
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
}

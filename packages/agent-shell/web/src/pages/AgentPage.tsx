import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useOutletContext, useParams } from "react-router-dom";
import type { ChatMessage, SSEEvent } from "@steerable/agent-protocol";
import { useChatStream } from "@steerable/agent-ui";
import { ChatHeader } from "@/components/ChatHeader";
import type { ChatMode } from "@/components/chat/ChatInput";
import {
  ChatProjectBadge,
  pickOrCreateProjectFromDirectory,
} from "@/components/chat/ChatProjectBadge";
import { ContextUsagePill } from "@/components/chat/ContextUsagePill";
import type { ExecutedAction } from "@/components/chat/ExecutedActionsCard";
import {
  inspectTaskTitle,
  type InspectTaskInput,
} from "@/components/chat/executed-actions-model";
import { HomeFooterSlot } from "@/components/chat/HomeFooterSlot";
import { LocalChatPanel } from "@/components/chat/LocalChatPanel";
import { ModelPicker } from "@/components/chat/ModelPicker";
import type { ChildInfo } from "@/components/chat/OrchestrationChildrenCard";
import { foldOrchestrationChildEvents } from "@/components/chat/orchestration-children-model";
import type { SuggestedRepliesState } from "@/components/chat/suggested-replies-model";
import type { TurnFile } from "@/components/chat/turn-files";
import { parseTurnBlocks, type TurnBlock } from "@/components/chat/turn-timeline";
import type { TurnUsage } from "@/components/chat/turn-usage";
import { useChatTasks } from "@/components/chat/useChatTasks";
import { useGoalAndLoops } from "@/components/chat/useGoalAndLoops";
import { LocalLlmSettingsModal } from "@/components/LocalLlmSettingsModal";
import { useChatModelSelection } from "@/hooks/useChatModelSelection";
import {
  isLlmCredentialMissing,
  useLlmCredentialStatus,
} from "@/hooks/useLlmCredentialStatus";
import { useProjects } from "@/hooks/useProjects";
import { t } from "@/i18n";
import type { AgentOutletContext } from "@/layouts/AgentLayout";
import { notifyActiveLlmConnection } from "@/lib/active-llm-connection";
import {
  parseMemorySlashCommand,
  PlanActionContext,
  readChatModeForSession,
  writeChatModeForSession,
} from "@/lib/chat-mode-store";
import {
  createHostChatTransport,
  regenerateChatMessage,
} from "@/lib/chat-transport";
import {
  persistExecPolicy,
  readStoredExecPolicy,
  type ExecPolicy,
} from "@/lib/exec-policy";
import { getHostBridge, hasHostBridge } from "@/lib/host-bridge";
import { clampWebChatMode, hostToolChrome, settingsChrome } from "@/lib/host-tools";
import { trackBehavior } from "@/lib/insights";
import {
  compactChat,
  getChatProjectContext,
  proposeMemoryRefinement,
  updateChatProject,
  type ChatLiveStream,
  type SavedMemoryNotice,
} from "@/lib/local-api";
import { readOrchestrationSetting } from "@/lib/orchestration-settings";
import { takePendingFirstMessage } from "@/lib/pending-first-message";
import { refreshSlashSources } from "@/lib/slash-sources";
import { ChatInputBannerStack } from "./agent-page/ChatInputBannerStack";
import { EmptyChatGate } from "./agent-page/EmptyChatGate";
import {
  createCredentialSetupCancelledError,
  renderLlmModalNotice,
  type LlmModalOpenMode,
} from "./agent-page/llm-modal-helpers";
import {
  applyComposerTurnSettings,
  buildMemorySettingsUrl,
  type ComposerTurnSettings,
} from "./agent-page/persisted-hydration";
import {
  captureChatPanelScreenshot,
  useOrchestrationChildActions,
  useTurnFailureAction,
} from "./agent-page/useChildAndFailureActions";
import { useHydratedChatHistory } from "./agent-page/useHydratedChatHistory";
import { usePlanModeActions } from "./agent-page/usePlanModeActions";
import {
  useFlushRemoteFollowUpsOnIdle,
  useRemoteLiveStreamState,
  useRemoteLiveStreamSync,
} from "./agent-page/useRemoteLiveStream";
import {
  buildEffectiveMessages,
  useFreezeTurnMetricsOnStreamEnd,
  useTurnStreamArtifacts,
} from "./agent-page/useTurnStreamArtifacts";

export {
  ChatInputBannerStack,
  type ChatInputBannerStackProps,
} from "./agent-page/ChatInputBannerStack";
export { EmptyChatGate } from "./agent-page/EmptyChatGate";
export {
  createCredentialSetupCancelledError,
  renderLlmModalNotice,
  type LlmModalOpenMode,
} from "./agent-page/llm-modal-helpers";
export {
  applyComposerTurnSettings,
  buildMemorySettingsUrl,
  chronological,
  extractPersistedActions,
  extractPersistedDurations,
  extractPersistedTimelines,
  extractPersistedTurnFiles,
  extractPersistedTurnUsage,
  mergeRegistryChildren,
  mergeSavedMemoriesJson,
  stampContinuedMetadataJson,
  type ChatMessageWithMetadata,
  type ComposerTurnSettings,
  type MemorySettingsTarget,
} from "./agent-page/persisted-hydration";
export {
  captureChatPanelScreenshot,
  useOrchestrationChildActions,
  useTurnFailureAction,
  type UseTurnFailureActionOptions,
} from "./agent-page/useChildAndFailureActions";
export {
  useHydratedChatHistory,
  type HydratedChatHistory,
} from "./agent-page/useHydratedChatHistory";
export {
  usePlanModeActions,
  type UsePlanModeActionsOptions,
} from "./agent-page/usePlanModeActions";
export {
  useFlushRemoteFollowUpsOnIdle,
  useRemoteLiveStreamState,
  useRemoteLiveStreamSync,
} from "./agent-page/useRemoteLiveStream";
export {
  buildEffectiveMessages,
  useFreezeTurnMetricsOnStreamEnd,
  useTurnStreamArtifacts,
  type InitialTurnArtifacts,
  type TurnStreamArtifacts,
} from "./agent-page/useTurnStreamArtifacts";

/**
 * Routing layer for `/agent` and `/agent/:chatId`:
 *   - `AgentPage` picks `EmptyChatGate` vs `AgentChatLoader` based on URL params.
 *   - `AgentChatLoader` hydrates initial history before mounting `AgentChatView`
 *     so `useChatStream`'s one-time `initialMessages` reducer seed is race-free.
 *   - `AgentChatView` owns the active chat stream and remounts on `chatId` or
 *     branch/regenerate ticks (`key={chatId}`).
 */
export function AgentPage() {
  const { chatId } = useParams<{ chatId?: string }>();
  const [branchTick, setBranchTick] = useState(0);
  const bumpBranchTick = useCallback(() => setBranchTick((prev) => prev + 1), []);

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

function AgentChatLoader({
  chatId,
  onBranchTick,
}: {
  chatId: string;
  onBranchTick: () => void;
}) {
  const hydrated = useHydratedChatHistory(chatId);

  if (hydrated.initialMessages === null) {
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
      initialMessages={hydrated.initialMessages}
      initialExecutedActions={hydrated.initialExecutedActions}
      initialTimelines={hydrated.initialTimelines}
      initialDurations={hydrated.initialDurations}
      initialTurnFiles={hydrated.initialTurnFiles}
      initialTurnUsage={hydrated.initialTurnUsage}
      initialOrchestrationChildren={hydrated.initialOrchestrationChildren}
      initialSuggestedReplies={hydrated.initialSuggestedReplies}
      initialInterrupted={hydrated.initialInterrupted}
      initialLiveStream={hydrated.initialLiveStream}
      hydrationError={hydrated.hydrationError}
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
  initialInterrupted: boolean;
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

  const showProjectsChrome = hostToolChrome("projects");
  const { projects, refresh: fetchProjects } = useProjects();
  const chatProject = chat?.projectId
    ? (projects.find((p) => p.id === chat.projectId) ?? null)
    : null;
  const initialSessionMode = useMemo(
    () => readChatModeForSession(chatId, initialMessages),
    [chatId, initialMessages],
  );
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
      ) =>
        inner.stream(
          applyComposerTurnSettings(input, composerSettingsRef.current),
          onEvent,
        ),
      steer: (content: string) => {
        if (!inner.steer) return Promise.resolve(false);
        return inner.steer(content, {
          execPolicy: composerSettingsRef.current.execPolicy,
        });
      },
    };
  }, [chatId]);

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

  const { liveStream, setLiveStream, liveStreamEpochRef } =
    useRemoteLiveStreamState(initialLiveStream);
  const artifacts = useTurnStreamArtifacts({
    initialMessages,
    initialExecutedActions,
    initialTimelines,
    initialDurations,
    initialTurnFiles,
    initialTurnUsage,
    initialOrchestrationChildren,
    initialSuggestedReplies,
  });

  const navigate = useNavigate();
  const [mode, setMode] = useState<ChatMode>(initialSessionMode);
  const [execPolicy, setExecPolicy] = useState<ExecPolicy>(readStoredExecPolicy);
  const [manualMemoryNotice, setManualMemoryNotice] =
    useState<SavedMemoryNotice | null>(null);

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
    onUnknownEvent: artifacts.handleUnknownEvent,
    onStreamError: handleStreamError,
  });
  artifacts.latestMessagesRef.current = messages;

  const {
    remoteStreaming,
    remoteFollowUps,
    remoteFollowUpsRef,
    updateRemoteFollowUps,
    steerRemote,
    wasLiveActiveRef,
  } = useRemoteLiveStreamSync({
    chatId,
    liveStream,
    setLiveStream,
    liveStreamEpochRef,
    isStreaming,
    steerTransport: transport.steer,
    setMessages,
    appendMessage,
    resetTailLiveMetadata: artifacts.resetTailLiveMetadata,
    applyMemorySavedEvent: artifacts.applyMemorySavedEvent,
  });

  const [interrupted, setInterrupted] = useState(initialInterrupted);
  useFreezeTurnMetricsOnStreamEnd(isStreaming, messages, artifacts);

  const handleCancel = useCallback(() => {
    transport.cancelActive();
    updateRemoteFollowUps(() => []);
  }, [transport, updateRemoteFollowUps]);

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
  const [newChatError, setNewChatError] = useState<string | null>(null);

  const openChatLlmSettings = useCallback(
    (preferredMode?: "manual" | "onboarding") => {
      setInterceptStillMissing(false);
      setLlmModalMode(
        preferredMode ?? (missingLlmKey ? "onboarding" : "manual"),
      );
    },
    [missingLlmKey],
  );

  const dispatchChatTurn = useCallback(
    (input: { content: string; metadata?: Record<string, unknown> }) => {
      trackBehavior("composer_send", {
        empty: !input.content.trim(),
        mode: input.metadata?.mode === "plan" ? "plan" : "agent",
        execPolicy,
        length: input.content.trim().length,
      });
      artifacts.resetTurnForSend();
      setInterrupted(false);
      const metadata = {
        ...input.metadata,
        ...(modelOverride ? { model: modelOverride } : {}),
        ...(connectionId ? { llmConnectionId: connectionId } : {}),
        ...(effortOverride ? { reasoningEffort: effortOverride } : {}),
        ...(execPolicy === "full" ? { execPolicy: "full" } : {}),
        orchestration: readOrchestrationSetting(),
      };
      return sendUserMessage({
        ...input,
        metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
      });
    },
    [
      artifacts.resetTurnForSend,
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
          setNewChatError(
            t("Usage: /refine <preference or project rule to remember>"),
          );
          return;
        }
        if (hasHostBridge()) {
          const scope = chatProject
            ? ("workspace" as const)
            : ("user" as const);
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
                  t(
                    "This memory rule was previously withdrawn or conflicts with manual edits.",
                  ),
                );
              }
            })
            .catch((err: unknown) =>
              setNewChatError(
                err instanceof Error ? err.message : String(err),
              ),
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
          pendingChatSubmitRef.current.reject(
            createCredentialSetupCancelledError(),
          );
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
    if (
      stillMissing &&
      (llmModalMode === "intercept" || llmModalMode === "onboarding")
    ) {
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
    [
      handleCancel,
      handleSubmit,
      isStreaming,
      messages,
      mode,
      setMessages,
      transport,
    ],
  );

  const handleSelectSuggestion = useCallback(
    (text: string) => {
      void handleSubmit({ content: text });
    },
    [handleSubmit],
  );

  const {
    childActionError,
    handleContinueChild,
    handleStopChild,
    clearChildActionError,
  } = useOrchestrationChildActions(chatId, handleSubmit);

  useFlushRemoteFollowUpsOnIdle({
    chatId,
    liveStreamActive: liveStream.active === true,
    wasLiveActiveRef,
    remoteFollowUpsRef,
    updateRemoteFollowUps,
    setMessages,
    handleSubmit,
    followUpUserMessage,
    onBranchTick,
  });

  const { setSuggestedReplies } = artifacts;
  useEffect(() => {
    const bridge = getHostBridge();
    if (!bridge?.onSuggestedReplies) return;
    return bridge.onSuggestedReplies((payload) => {
      if (payload.chatId !== chatId) return;
      if (
        !Array.isArray(payload.suggestions) ||
        payload.suggestions.length === 0
      ) {
        return;
      }
      setSuggestedReplies({
        messageId: payload.messageId,
        suggestions: payload.suggestions,
      });
    });
  }, [chatId, setSuggestedReplies]);

  const { registerChatMessageSender } = ctx;
  useEffect(() => {
    registerChatMessageSender(handleSubmit);
    return () => registerChatMessageSender(null);
  }, [registerChatMessageSender, handleSubmit]);

  const handleContinueInterrupted = useCallback(() => {
    if (isStreaming) return;
    setInterrupted(false);
    artifacts.prepareTurnForResume(setMessages);
    const metadata = {
      ...(mode === "plan" ? { mode: "plan" as const } : {}),
      ...(execPolicy === "full" ? { execPolicy: "full" as const } : {}),
    };
    return resumeTurn({
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    });
  }, [
    isStreaming,
    artifacts.prepareTurnForResume,
    setMessages,
    mode,
    execPolicy,
    resumeTurn,
  ]);

  const handleDismissInterrupted = useCallback(() => {
    setInterrupted(false);
  }, []);

  const openOnboardingLlmSettings = useCallback(() => {
    openChatLlmSettings("onboarding");
  }, [openChatLlmSettings]);

  const failureAction = useTurnFailureAction({
    chatId,
    chat,
    ctx,
    canConfigureLlm,
    isStreaming,
    navigate,
    onBranchTick,
    onContinueInterrupted: handleContinueInterrupted,
    onOpenOnboardingLlmSettings: openOnboardingLlmSettings,
    onError: setNewChatError,
  });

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

  const pendingFirstSentRef = useRef(false);
  useEffect(() => {
    if (pendingFirstSentRef.current) return;
    const pending = takePendingFirstMessage(chatId);
    if (!pending) return;
    pendingFirstSentRef.current = true;
    const pendingModel =
      typeof pending.metadata?.model === "string"
        ? pending.metadata.model
        : null;
    const pendingConnection =
      typeof pending.metadata?.llmConnectionId === "string"
        ? pending.metadata.llmConnectionId
        : null;
    const pendingEffort =
      typeof pending.metadata?.reasoningEffort === "string"
        ? pending.metadata.reasoningEffort
        : null;
    if (pendingModel && pendingConnection) {
      chatModel.select({
        connectionId: pendingConnection,
        model: pendingModel,
      });
    }
    if (pendingEffort) setEffortOverride(pendingEffort);
    if (pending.metadata?.mode === "plan") {
      handleModeChange("plan");
    }
    void handleSubmit({
      content: pending.content,
      metadata: pending.metadata,
    });
  }, [
    chatId,
    handleSubmit,
    handleModeChange,
    chatModel.select,
    setEffortOverride,
  ]);

  const handleShare = useCallback(() => captureChatPanelScreenshot(), []);

  const handleSelectAgent = useCallback(
    (agentId: string) => {
      ctx.setSelectedAgentId(agentId);
    },
    [ctx],
  );

  const remoteContent = remoteStreaming ? (liveStream.content ?? "") : null;
  const effectiveMessages = useMemo<ChatMessage[]>(
    () =>
      buildEffectiveMessages(
        messages,
        artifacts.liveMetadataByMessageId,
        artifacts.tailLiveMetadata,
        remoteContent,
        chatId,
      ),
    [
      messages,
      artifacts.liveMetadataByMessageId,
      artifacts.tailLiveMetadata,
      remoteContent,
      chatId,
    ],
  );
  const effectiveIsStreaming = isStreaming || remoteStreaming;

  useEffect(() => {
    if (!chatId) return;
    window.dispatchEvent(
      new CustomEvent("chat:streaming-change", {
        detail: { chatId, isStreaming: effectiveIsStreaming },
      }),
    );
    return () => {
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
    : artifacts.currentTurnActions;
  const effectiveCurrentTurnTimeline: TurnBlock[] | undefined = remoteStreaming
    ? (parseTurnBlocks(liveStream.timeline) ?? undefined)
    : artifacts.currentTurnTimeline;
  const effectiveCurrentTurnChildren: ChildInfo[] = remoteStreaming
    ? foldOrchestrationChildEvents(
        (liveStream.children ?? []) as ReadonlyArray<Record<string, unknown>>,
      )
    : artifacts.currentTurnChildren;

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
    artifacts.suggestedReplies &&
    (artifacts.suggestedReplies.messageId === lastAssistantId ||
      artifacts.suggestedReplies.messageId === artifacts.tailAssistantDbId)
      ? artifacts.suggestedReplies.suggestions
      : undefined;
  const visiblePendingFollowUps = [
    ...pendingFollowUps.map((message) => message.content),
    ...remoteFollowUps,
  ];
  const chatOutputs = useMemo(() => {
    const merged: TurnFile[] = [];
    for (const files of Object.values(artifacts.turnFilesByMessageId)) {
      merged.push(...files);
    }
    merged.push(...artifacts.currentTurnFiles);
    return merged;
  }, [artifacts.turnFilesByMessageId, artifacts.currentTurnFiles]);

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

  const planActionContextValue = usePlanModeActions({
    chatId,
    chat,
    ctx,
    showProjectsChrome,
    execPolicy,
    modelOverride,
    connectionId,
    effortOverride,
    effectiveMessages,
    effectiveIsStreaming,
    interrupted,
    navigate,
    onModeChange: handleModeChange,
    onSubmit: handleSubmit,
    onError: setNewChatError,
  });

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
          onPickStarterFolder={
            showProjectsChrome &&
            !chat?.projectId &&
            getHostBridge()?.local?.selectDirectory
              ? async () => {
                  // A directly opened chat may be outside the loaded sidebar page.
                  if (!chat && (await getChatProjectContext(chatId)).project) {
                    return;
                  }
                  const picked = await pickOrCreateProjectFromDirectory(
                    projects,
                    fetchProjects,
                  );
                  if (picked) {
                    await updateChatProject(chatId, picked.id);
                    await ctx.refreshChats();
                  }
                }
              : undefined
          }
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
                  await regenerateChatMessage(chatId, messageId);
                  onBranchTick();
                }
              : undefined
          }
          onEditUserMessage={hasHostBridge() ? handleEditUserMessage : undefined}
          inputPlaceholder={t(
            "Message the Agent, type / for skills and commands…",
          )}
          agents={ctx.agents}
          chats={ctx.chats}
          currentAgent={agent}
          selectedAgentId={ctx.selectedAgentId}
          onSelectAgent={handleSelectAgent}
          executedActionsByMessageId={artifacts.executedActionsByMessageId}
          currentTurnActions={effectiveCurrentTurnActions}
          timelineByMessageId={artifacts.timelineByMessageId}
          currentTurnTimeline={effectiveCurrentTurnTimeline}
          currentTurnStartedAtMs={artifacts.currentTurnStartedAtMs}
          durationByMessageId={artifacts.durationByMessageId}
          currentLlmSpeed={artifacts.currentLlmSpeed}
          llmSpeedByMessageId={artifacts.llmSpeedByMessageId}
          turnFilesByMessageId={artifacts.turnFilesByMessageId}
          currentTurnFiles={artifacts.currentTurnFiles}
          turnUsageByMessageId={artifacts.turnUsageByMessageId}
          currentTurnUsage={artifacts.currentTurnUsage}
          currentTurnChildren={effectiveCurrentTurnChildren}
          orchestrationChildrenByMessageId={
            artifacts.orchestrationChildrenByMessageId
          }
          currentRound={artifacts.currentRound}
          retryState={artifacts.retryState}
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
          onDismissChildActionError={clearChildActionError}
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
                onSelectModel={(next) => {
                  if (next == null) chatModel.select(null);
                }}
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
                liveCachedPromptTokens={
                  artifacts.currentTurnUsage?.cachedPromptTokens
                }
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
            <ChatInputBannerStack
              chatId={chatId}
              isEmptyIdleChat={
                effectiveMessages.length === 0 && !effectiveIsStreaming
              }
              credentialStatus={credentialStatus}
              modelOverride={modelOverride}
              credentialLoading={credentialLoading}
              missingLlmKey={missingLlmKey}
              canConfigureLlm={canConfigureLlm}
              onOpenOnboardingSetup={openOnboardingLlmSettings}
              navigate={navigate}
              refreshAgents={ctx.refreshAgents}
              newChatError={newChatError}
              onDismissNewChatError={() => setNewChatError(null)}
              manualMemoryNotice={manualMemoryNotice}
              onDismissManualMemoryNotice={() => setManualMemoryNotice(null)}
              onOpenMemorySettings={handleOpenMemorySettings}
              goal={goal}
              loops={loops}
              onGoalLoopsChanged={() => {
                void refreshGoal();
                void refreshLoops();
              }}
              showProjectsChrome={showProjectsChrome}
              chatProject={chatProject}
              onProjectTrustChanged={fetchProjects}
            />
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
            title={
              llmModalMode === "onboarding"
                ? t("Set up model service")
                : undefined
            }
            onClose={handleCloseChatLlmModal}
            onSaved={handleSavedChatLlmModal}
            initialConnectionId={
              llmModalMode === "manual" ? undefined : (connectionId ?? "default")
            }
            focusKey={
              llmModalMode === "onboarding" || llmModalMode === "intercept"
            }
            collapseAdvanced={
              llmModalMode === "onboarding" || llmModalMode === "intercept"
            }
            notice={renderLlmModalNotice(llmModalMode, interceptStillMissing)}
          />
        )}
      </div>
    </PlanActionContext.Provider>
  );
}

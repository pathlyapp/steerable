import { useEffect, useState } from "react";
import type { ChatMessage } from "@steerable/agent-protocol";
import type { ExecutedAction } from "@/components/chat/ExecutedActionsCard";
import type { ChildInfo } from "@/components/chat/OrchestrationChildrenCard";
import { extractPersistedOrchestrationChildren } from "@/components/chat/orchestration-children-model";
import {
  extractLatestSuggestedReplies,
  type SuggestedRepliesState,
} from "@/components/chat/suggested-replies-model";
import type { TurnFile } from "@/components/chat/turn-files";
import type { TurnBlock } from "@/components/chat/turn-timeline";
import type { TurnUsage } from "@/components/chat/turn-usage";
import { getHostBridge, hasHostBridge } from "@/lib/host-bridge";
import { getChatLiveStream, type ChatLiveStream } from "@/lib/local-api";
import {
  chronological,
  extractPersistedActions,
  extractPersistedDurations,
  extractPersistedTimelines,
  extractPersistedTurnFiles,
  extractPersistedTurnUsage,
  mergeRegistryChildren,
  type ChatMessageWithMetadata,
} from "./persisted-hydration";

export interface HydratedChatHistory {
  initialMessages: ChatMessage[] | null;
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
}

/**
 * Hydrates persisted messages, per-turn metadata artifacts, interrupted turn
 * status, and any active live-stream snapshot before `AgentChatView` mounts.
 *
 * Sub-agent registry reconciliation runs asynchronously after primary hydration
 * so slow or starting backend processes never block initial chat rendering.
 */
export function useHydratedChatHistory(chatId: string): HydratedChatHistory {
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
    useState<SuggestedRepliesState | null>(null);
  const [initialInterrupted, setInitialInterrupted] = useState(false);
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
        const persistedChildren = extractPersistedOrchestrationChildren(
          response.messages,
        );
        setInitialOrchestrationChildren(persistedChildren);
        const messageIds = ordered.map((message) => message.id);
        void mergeRegistryChildren(chatId, persistedChildren, messageIds)
          .then((merged) => {
            if (cancelled) return;
            setInitialOrchestrationChildren(merged);
          })
          .catch(() => {
            // Keep event-derived children when registry lookup fails.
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

  return {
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
  };
}

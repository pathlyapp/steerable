import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatMessage } from "@steerable/agent-protocol";
import type { SteerOutcome } from "@steerable/agent-ui";
import { getHostBridge } from "@/lib/host-bridge";
import {
  getChatLiveStream,
  type ChatLiveStream,
  type LocalChatMessage,
  type SavedMemoryNotice,
} from "@/lib/local-api";
import {
  chronological,
  type ChatMessageWithMetadata,
} from "./persisted-hydration";

export function useRemoteLiveStreamState(initialLiveStream: ChatLiveStream) {
  const [liveStream, setLiveStream] = useState<ChatLiveStream>(initialLiveStream);
  const liveStreamEpochRef = useRef(0);
  return { liveStream, setLiveStream, liveStreamEpochRef };
}

export interface RemoteLiveStreamSyncOptions {
  chatId: string;
  liveStream: ChatLiveStream;
  setLiveStream: React.Dispatch<React.SetStateAction<ChatLiveStream>>;
  liveStreamEpochRef: React.MutableRefObject<number>;
  isStreaming: boolean;
  steerTransport: ((content: string) => Promise<boolean>) | undefined;
  setMessages: (messages: ChatMessage[]) => void;
  appendMessage: (message: ChatMessage) => void;
  resetTailLiveMetadata: () => void;
  applyMemorySavedEvent: (
    targetId: string,
    incoming: SavedMemoryNotice[],
    setMessages: (messages: ChatMessage[]) => void,
  ) => void;
}

/**
 * Coordinates remote in-flight turn snapshots when returning to a chat whose
 * backend turn was started by an earlier mount or a background pack event.
 */
export function useRemoteLiveStreamSync({
  chatId,
  liveStream,
  setLiveStream,
  liveStreamEpochRef,
  isStreaming,
  steerTransport,
  setMessages,
  appendMessage,
  resetTailLiveMetadata,
  applyMemorySavedEvent,
}: RemoteLiveStreamSyncOptions) {
  const awaitingRemoteActiveSnapshotRef = useRef(false);
  useEffect(() => {
    awaitingRemoteActiveSnapshotRef.current = false;
    resetTailLiveMetadata();
  }, [chatId, resetTailLiveMetadata]);

  useEffect(() => {
    const bridge = getHostBridge();
    if (!bridge?.onPackEvent) return;
    const offStarted = bridge.onPackEvent("chat-turn-started", (value) => {
      const payload = value as { chatId?: string };
      if (payload.chatId === chatId) {
        awaitingRemoteActiveSnapshotRef.current = true;
        liveStreamEpochRef.current += 1;
        setLiveStream((current) => ({ ...current, active: true }));
      }
    });
    const offFinished = bridge.onPackEvent("chat-turn-finished", (value) => {
      const payload = value as { chatId?: string };
      if (payload.chatId !== chatId) return;
      awaitingRemoteActiveSnapshotRef.current = false;
      liveStreamEpochRef.current += 1;
      setLiveStream({ active: false });
      void bridge.localBackend
        .request<{
          messages?: LocalChatMessage[];
        }>({
          method: "GET",
          path: `/api/v2/chats/${encodeURIComponent(chatId)}/messages?limit=200`,
        })
        .then((response) => {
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
      if (
        !Array.isArray(payload.savedMemories) ||
        payload.savedMemories.length === 0
      ) {
        return;
      }
      applyMemorySavedEvent(
        payload.messageId,
        payload.savedMemories,
        setMessages,
      );
    });
    return () => {
      offStarted();
      offFinished();
      offMemorySaved();
    };
  }, [
    chatId,
    setMessages,
    liveStreamEpochRef,
    setLiveStream,
    applyMemorySavedEvent,
  ]);

  const remoteStreaming = liveStream.active === true && !isStreaming;
  const [remoteFollowUps, setRemoteFollowUps] = useState<string[]>([]);
  const remoteFollowUpsRef = useRef<string[]>([]);
  const updateRemoteFollowUps = useCallback(
    (update: (current: string[]) => string[]) => {
      const next = update(remoteFollowUpsRef.current);
      remoteFollowUpsRef.current = next;
      setRemoteFollowUps(next);
    },
    [],
  );

  const steerRemote = useCallback(
    async (text: string): Promise<SteerOutcome> => {
      const ok = steerTransport ? await steerTransport(text) : false;
      if (ok) {
        appendMessage({
          id: `user_steer_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
          role: "user",
          content: text,
          createdAt: new Date().toISOString(),
        });
        return "steered";
      }
      return "queued";
    },
    [steerTransport, appendMessage],
  );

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
        // Keep the previous snapshot frame on transient poll errors.
      }
    };
    void poll();
    const id = window.setInterval(poll, 750);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [chatId, remoteStreaming, liveStreamEpochRef, setLiveStream]);

  const wasLiveActiveRef = useRef(liveStream.active === true);

  return {
    remoteStreaming,
    remoteFollowUps,
    remoteFollowUpsRef,
    updateRemoteFollowUps,
    steerRemote,
    wasLiveActiveRef,
  };
}

export interface FlushRemoteFollowUpsOptions {
  chatId: string;
  liveStreamActive: boolean;
  wasLiveActiveRef: React.MutableRefObject<boolean>;
  remoteFollowUpsRef: React.MutableRefObject<string[]>;
  updateRemoteFollowUps: (update: (current: string[]) => string[]) => void;
  setMessages: (messages: ChatMessage[]) => void;
  handleSubmit: (input: {
    content: string;
    metadata?: Record<string, unknown>;
  }) => unknown;
  followUpUserMessage: (input: { content: string }) => void;
  onBranchTick: () => void;
}

/**
 * When a remote active turn transitions to idle, send any follow-ups queued
 * while waiting (reconciling persisted messages first), or remount to hydrate
 * the finished turn when no follow-ups are pending.
 */
export function useFlushRemoteFollowUpsOnIdle({
  chatId,
  liveStreamActive,
  wasLiveActiveRef,
  remoteFollowUpsRef,
  updateRemoteFollowUps,
  setMessages,
  handleSubmit,
  followUpUserMessage,
  onBranchTick,
}: FlushRemoteFollowUpsOptions) {
  useEffect(() => {
    const nowActive = liveStreamActive === true;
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
            // Proceed with queued follow-ups even if message refresh fails.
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
    liveStreamActive,
    onBranchTick,
    remoteFollowUpsRef,
    setMessages,
    updateRemoteFollowUps,
    wasLiveActiveRef,
  ]);
}

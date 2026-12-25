import { useCallback, useState } from "react";
import type { NavigateFunction } from "react-router-dom";
import type { FailureAction } from "@/components/chat/turn-failure";
import { t } from "@/i18n";
import type { AgentOutletContext } from "@/layouts/AgentLayout";
import { getHostBridge, hasHostBridge } from "@/lib/host-bridge";
import { settingsChrome } from "@/lib/host-tools";
import { compactChat, type LocalChat } from "@/lib/local-api";

export function useOrchestrationChildActions(
  chatId: string,
  onSubmit: (input: {
    content: string;
    metadata?: Record<string, unknown>;
  }) => unknown,
) {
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
        setChildActionError(err instanceof Error ? err.message : String(err));
        return;
      }
      void onSubmit({
        content: t(
          'Continue sub-agent {child} by calling agent_send with childId "{child}" and this message: {message}',
          { child: childId, message: hint },
        ),
      });
    },
    [chatId, onSubmit],
  );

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

  const clearChildActionError = useCallback(() => {
    setChildActionError(null);
  }, []);

  return {
    childActionError,
    handleContinueChild,
    handleStopChild,
    clearChildActionError,
  };
}

export interface UseTurnFailureActionOptions {
  chatId: string;
  chat: LocalChat | null;
  ctx: AgentOutletContext;
  canConfigureLlm: boolean;
  isStreaming: boolean;
  navigate: NavigateFunction;
  onBranchTick: () => void;
  onContinueInterrupted: () => unknown;
  onOpenOnboardingLlmSettings: () => void;
  onError: (message: string) => void;
}

export function useTurnFailureAction({
  chatId,
  chat,
  ctx,
  canConfigureLlm,
  isStreaming,
  navigate,
  onBranchTick,
  onContinueInterrupted,
  onOpenOnboardingLlmSettings,
  onError,
}: UseTurnFailureActionOptions) {
  return useCallback(
    (action: FailureAction) => {
      switch (action.kind) {
        case "retry":
          return {
            onClick: () => void onContinueInterrupted(),
            disabled: isStreaming,
            busy: isStreaming,
            hint: isStreaming
              ? t("This chat is running. Continue when it finishes.")
              : undefined,
          };
        case "compact-and-retry":
          return hasHostBridge()
            ? {
                onClick: () => {
                  void compactChat(chatId)
                    .then(() => {
                      onBranchTick();
                      void onContinueInterrupted();
                    })
                    .catch((err: unknown) =>
                      onError(err instanceof Error ? err.message : String(err)),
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
          return settingsChrome("diagnose")
            ? { onClick: () => navigate("/settings") }
            : null;
        case "open-model-settings":
          return canConfigureLlm
            ? { onClick: onOpenOnboardingLlmSettings }
            : null;
        case "new-chat":
          return {
            onClick: () => {
              void ctx
                .createChat({
                  ...(chat?.projectId ? { projectId: chat.projectId } : {}),
                  ...(chat?.agentId ? { agentId: chat.agentId } : {}),
                })
                .then((id) => {
                  if (id) navigate(`/agent/${id}`);
                  else {
                    onError(t("Failed to create the chat. Please try again."));
                  }
                })
                .catch((err: unknown) =>
                  onError(err instanceof Error ? err.message : String(err)),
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
      isStreaming,
      navigate,
      onBranchTick,
      onContinueInterrupted,
      onError,
      onOpenOnboardingLlmSettings,
    ],
  );
}

export async function captureChatPanelScreenshot(): Promise<boolean> {
  if (!hasHostBridge()) return false;
  const bridge = getHostBridge()!;
  const panel = document.querySelector(".chat-panel-container");
  const rect = panel?.getBoundingClientRect();
  const result = await bridge.local?.captureScreenshot(
    rect && rect.width > 0 && rect.height > 0
      ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      : undefined,
  );
  return result?.success === true;
}

import { useCallback, useEffect, useMemo, useState } from "react";
import type { NavigateFunction } from "react-router-dom";
import type { ChatMessage } from "@steerable/agent-protocol";
import type { ChatMode } from "@/components/chat/ChatInput";
import { t } from "@/i18n";
import type { AgentOutletContext } from "@/layouts/AgentLayout";
import {
  dismissPlanMessage,
  resolveActionablePlan,
  writeChatModeForSession,
  type PlanActionContextValue,
} from "@/lib/chat-mode-store";
import type { ExecPolicy } from "@/lib/exec-policy";
import { hasHostBridge } from "@/lib/host-bridge";
import { getChatContextStatus, type LocalChat } from "@/lib/local-api";
import { setPendingFirstMessage } from "@/lib/pending-first-message";

export interface UsePlanModeActionsOptions {
  chatId: string;
  chat: LocalChat | null;
  ctx: AgentOutletContext;
  showProjectsChrome: boolean;
  execPolicy: ExecPolicy;
  modelOverride: string | null;
  connectionId: string | null;
  effortOverride: string | null;
  effectiveMessages: ChatMessage[];
  effectiveIsStreaming: boolean;
  interrupted: boolean;
  navigate: NavigateFunction;
  onModeChange: (next: ChatMode) => void;
  onSubmit: (input: {
    content: string;
    metadata?: Record<string, unknown>;
  }) => unknown;
  onError: (message: string) => void;
}

/**
 * Resolves actionable `<proposed_plan>` blocks on the latest settled assistant
 * message, tracks context window utilization for fresh-chat recommendations,
 * and wires in-place execution, fresh-chat execution, and dismissal handlers.
 */
export function usePlanModeActions({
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
  onModeChange,
  onSubmit,
  onError,
}: UsePlanModeActionsOptions): PlanActionContextValue | null {
  const [dismissedPlanVersion, setDismissedPlanVersion] = useState(0);
  const [planContextPercent, setPlanContextPercent] = useState<number | null>(
    null,
  );

  const handleExecutePlan = useCallback(() => {
    onModeChange("agent");
    void onSubmit({ content: t("Start executing the plan above.") });
  }, [onModeChange, onSubmit]);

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
          onError(t("Failed to create the chat. Please try again."));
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
        onError(err instanceof Error ? err.message : String(err));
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
      onError,
    ],
  );

  const handleDismissPlan = useCallback(
    (messageId: string) => {
      dismissPlanMessage(chatId, messageId);
      setDismissedPlanVersion((v) => v + 1);
      requestAnimationFrame(() => {
        (
          document.querySelector(
            '[data-testid="chat-input"]',
          ) as HTMLElement | null
        )?.focus();
      });
    },
    [chatId],
  );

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

  return useMemo(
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
}

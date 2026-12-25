import type { NavigateFunction } from "react-router-dom";
import { GoalLoopStatusBar } from "@/components/chat/GoalLoopStatusBar";
import { HomeOnboardingCard } from "@/components/chat/HomeOnboardingCard";
import { LlmOnboardingCard } from "@/components/chat/LlmOnboardingCard";
import { MemorySaveNoticeBar } from "@/components/chat/MemorySaveNoticeBar";
import { ProjectTrustBanner } from "@/components/chat/ProjectTrustBanner";
import { t } from "@/i18n";
import type {
  LlmCredentialStatus,
  LocalGoal,
  LocalMonitoredLoop,
  LocalProject,
  SavedMemoryNotice,
} from "@/lib/local-api";

export interface ChatInputBannerStackProps {
  chatId: string;
  isEmptyIdleChat: boolean;
  credentialStatus: LlmCredentialStatus | null;
  modelOverride: string | null;
  credentialLoading: boolean;
  missingLlmKey: boolean;
  canConfigureLlm: boolean;
  onOpenOnboardingSetup: () => void;
  navigate: NavigateFunction;
  refreshAgents: () => Promise<void>;
  newChatError: string | null;
  onDismissNewChatError: () => void;
  manualMemoryNotice: SavedMemoryNotice | null;
  onDismissManualMemoryNotice: () => void;
  onOpenMemorySettings: (target: {
    scope: "user" | "workspace" | "tenant";
    scopeId: string;
  }) => void;
  goal: LocalGoal | null;
  loops: LocalMonitoredLoop[];
  onGoalLoopsChanged: () => void;
  showProjectsChrome: boolean;
  chatProject: LocalProject | null;
  onProjectTrustChanged: () => void;
}

export function ChatInputBannerStack({
  chatId,
  isEmptyIdleChat,
  credentialStatus,
  modelOverride,
  credentialLoading,
  missingLlmKey,
  canConfigureLlm,
  onOpenOnboardingSetup,
  navigate,
  refreshAgents,
  newChatError,
  onDismissNewChatError,
  manualMemoryNotice,
  onDismissManualMemoryNotice,
  onOpenMemorySettings,
  goal,
  loops,
  onGoalLoopsChanged,
  showProjectsChrome,
  chatProject,
  onProjectTrustChanged,
}: ChatInputBannerStackProps) {
  return (
    <>
      {isEmptyIdleChat ? (
        <HomeOnboardingCard
          status={credentialStatus}
          modelOverride={modelOverride}
          loading={credentialLoading}
          missing={missingLlmKey}
          onOpenSetup={canConfigureLlm ? onOpenOnboardingSetup : undefined}
          onNavigate={navigate}
          refreshAgents={refreshAgents}
        />
      ) : missingLlmKey ? (
        <LlmOnboardingCard
          variant="inline"
          onOpenSetup={onOpenOnboardingSetup}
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
            onClick={onDismissNewChatError}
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
              onOpenMemorySettings({
                scope: manualMemoryNotice.scope,
                scopeId: manualMemoryNotice.scopeId,
              })
            }
          />
          <button
            type="button"
            onClick={onDismissManualMemoryNotice}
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
        onChanged={onGoalLoopsChanged}
      />
      {showProjectsChrome ? (
        <ProjectTrustBanner
          chatId={chatId}
          project={chatProject}
          onTrustChanged={onProjectTrustChanged}
        />
      ) : null}
    </>
  );
}

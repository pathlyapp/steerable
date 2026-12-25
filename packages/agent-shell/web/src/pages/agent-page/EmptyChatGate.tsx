import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useOutletContext, useSearchParams } from "react-router-dom";
import { pickDefaultAgentId } from "@/brand";
import {
  ChatInput,
  type ChatInputHandle,
  type ChatMode,
  type MentionReference,
} from "@/components/chat/ChatInput";
import {
  pickOrCreateProjectFromDirectory,
  ProjectPickerButton,
} from "@/components/chat/ChatProjectBadge";
import { EmptyChatHero } from "@/components/chat/EmptyChatHero";
import { HomeFooterSlot } from "@/components/chat/HomeFooterSlot";
import { HomeOnboardingCard } from "@/components/chat/HomeOnboardingCard";
import { HomeStarterGrid } from "@/components/chat/HomeStarterGrid";
import { MemorySaveNoticeBar } from "@/components/chat/MemorySaveNoticeBar";
import { ModelPicker } from "@/components/chat/ModelPicker";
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
  appendAttachmentRefs,
  collectImageAttachments,
  formatAttachmentFailures,
  saveChatAttachments,
  type AttachmentFile,
} from "@/lib/attachments";
import { clearChatDraft, getChatDraft, setChatDraft } from "@/lib/chat-draft-store";
import {
  parseMemorySlashCommand,
  parseModeSlashCommand,
  writeChatModeForSession,
} from "@/lib/chat-mode-store";
import {
  persistExecPolicy,
  readStoredExecPolicy,
  type ExecPolicy,
} from "@/lib/exec-policy";
import { hasHostBridge } from "@/lib/host-bridge";
import { clampWebChatMode, hostToolChrome, settingsChrome } from "@/lib/host-tools";
import { trackBehavior } from "@/lib/insights";
import {
  proposeMemoryRefinement,
  type SavedMemoryNotice,
} from "@/lib/local-api";
import { useMacWindowChrome } from "@/lib/mac-window-chrome";
import { setPendingFirstMessage } from "@/lib/pending-first-message";
import { refreshSlashSources } from "@/lib/slash-sources";
import {
  renderLlmModalNotice,
  type LlmModalOpenMode,
} from "./llm-modal-helpers";
import { buildMemorySettingsUrl } from "./persisted-hydration";

/**
 * Landing page when no `chatId` route parameter is present. Renders a full
 * standalone `ChatInput` hero composer: submitting creates the chat on demand,
 * persists attachments into the newly created session workspace, stores the
 * first message in `pending-first-message`, and navigates to `/agent/:id`
 * where `AgentChatView` dispatches it on mount.
 */
export function EmptyChatGate() {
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

  // Project pre-selection before a chat exists; forwarded to `createChat` on
  // first submit and initialized from `?projectId=` when opened from a project group.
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
      trackBehavior("composer_send", {
        empty: false,
        home: true,
        mode: effectiveMode === "plan" ? "plan" : "agent",
        execPolicy,
        length: trimmed.length,
      });

      const mentionedAgentIds = mentionReferences
        .filter((ref) => ref.type === "agent")
        .map((ref) => ref.id);
      const referencedChatIds = mentionReferences
        .filter((ref) => ref.type === "chat")
        .map((ref) => ref.id);
      // File path references and multimodal image metadata are assembled after
      // the chat is created and attachments are persisted to disk.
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
        const { files: resolvedFiles, failures } = await saveChatAttachments(id, files);
        if (failures.length > 0) {
          // Delete the empty chat if attachment saving fails so the user can
          // retry directly from the landing composer without losing files.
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
      } catch (err) {
        setCreateError(err instanceof Error ? err.message : String(err));
        setIsCreating(false);
      }
    },
    [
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
          <HomeOnboardingCard
            status={credentialStatus}
            modelOverride={modelOverride}
            loading={credentialLoading}
            missing={missingLlmKey}
            onOpenSetup={canConfigureLlm ? () => openHomeLlmSettings("onboarding") : undefined}
            onNavigate={navigate}
            refreshAgents={ctx.refreshAgents}
          />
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
                onSelectModel={(next) => {
                  if (next == null) homeModel.select(null);
                }}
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
          onPickProjectFolder={
            showProjectsChrome && !selectedProjectId
              ? async () => {
                  const picked = await pickOrCreateProjectFromDirectory(
                    projects,
                    fetchProjects,
                  );
                  if (picked) setSelectedProjectId(picked.id);
                }
              : undefined
          }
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

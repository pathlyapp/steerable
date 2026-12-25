import { classifyErrorMessage } from '@steerable/agent-protocol';
import { getSidecarSupervisor, type LlmMessage } from '../llm/index.js';
import {
  buildWorldState,
  streamCoreLoopTurn,
  type CoreLoopToolAction,
  type CoreLoopTurnOutcome,
  type SkillTurnContext,
  type StreamCoreLoopTurnOptions,
  type TurnFailureInfo,
  type TurnToolWire,
} from './coreloop-stream.js';
import {
  driveWithAutoContinue,
  mapEmptyTurnCompletionReason,
  resolveAutoContinueMax,
} from './auto-continue-helper.js';
import type { TurnSubagentParam } from './subagent-profiles.js';
import { presentToolCall } from '../tool-presentation.js';
import {
  appendTimelineDelta,
  dropAttemptBlocks,
  freezeTimelineReasoning,
  sealLastTimelineBlock,
  syncTimelineTools,
  type PersistedTurnBlock,
} from './turn-timeline.js';
import { turnDurationMs } from './turn-duration.js';
import { telemetryEnabled } from '../storage/index.js';
import type { ScopedStore } from '../storage/scoped-store.js';
import type { AgentToolPolicy } from './agent-capability.js';
import { recordInsightTurn } from '../insights/record.js';
import {
  resolveAntiHallucinationPolicy,
  sidecarWireProvider,
  usesOpenAiCompatExtras,
  withResolvedApiKey,
} from '../storage/llm-settings.js';
import { ensureCodeScratchDir } from '../code-scratch.js';
import { listChatGrantedDirectories } from './session-directory-grants.js';
import {
  egressBrokerOwnsCredential,
  getActiveEgressBroker,
} from '../sidecar/egress-proxy.js';
import { buildExecSandbox, parseExecPolicy } from '../sidecar/exec-sandbox.js';
import { storedAskResult, type ResolvedAsk } from '../sidecar/reverse-ask-user.js';
import { clampExecPolicy } from '../host-tools.js';
import {
  getResolvedHostTools,
  isProductLlmLocked,
  resolveTurnApproval,
  resolveTurnOrchestration,
} from '../host-tools-runtime.js';
import type { HookRunner } from '../hooks/index.js';
import { listSkillRoots } from './skill-loader.js';
import { generateChatTitle } from './ai-title.js';
import { generateSuggestedReplies } from './ai-suggestions.js';
import { productConfigDirectConnection } from '../product-config.js';
import { ensureWritableRoots } from '../project-home.js';
import { registerLiveStream, removeLiveStream } from './live-stream.js';
import {
  beginPackTurnObservers,
  collectPackExecWritableRoots,
  collectPackWorldState,
} from './pack-turn-hooks.js';
import { collectTurnFiles } from './turn-files.js';
import type { Principal } from '../auth/index.js';
import { getTurnSecurityContext } from './turn-security-context.js';
import { ensurePhase9Store } from '../storage/fde-fallback.js';
import { autoExtractTurnMemory } from '../memory/auto-extractor.js';
import { MemoryStore } from '../memory/store.js';
import { extractSavedMemoriesFromActions } from '../memory/tools.js';
import {
  coreLoopBudgetTokensFromEnv,
  isRoundBoundaryHook,
  readRetryNotice,
  readTurnFailureInfo,
  sse,
  sseData,
  traceFetchTimeoutMs,
  type LocalBackendBroadcast,
  type ResolvedChatProject,
  type StreamEmit,
  type StreamResult,
} from './router-helpers.js';

export interface TurnRunnerDeps {
  getStore: () => ScopedStore;
  broadcast: LocalBackendBroadcast | null;
  getHookRunner: () => HookRunner;
  takeAskReplay: (chatId: string) => ResolvedAsk | undefined;
  settingsForTurn: (payload: Record<string, unknown>) => Promise<{
    settings: ReturnType<typeof withResolvedApiKey>;
    connectionId?: string;
  }>;
  resolveChatProject: (chatId: string) => Promise<ResolvedChatProject | null>;
  resolveChatWorkspaceRoot: (chatId: string) => Promise<string>;
}

export interface CoreLoopTurnArgs {
  chatId: string;
  systemPrompt: string;
  messages: LlmMessage[];
  skillContext: SkillTurnContext | null;
  activeGoalObjective?: string;
  polluted?: boolean;
  turnTools: TurnToolWire[];
  toolPolicy: AgentToolPolicy;
  chatMode: 'agent' | 'plan';
  payload: Record<string, unknown>;
  emit: StreamEmit;
  signal?: AbortSignal;
  shouldGenerateTitle: boolean;
  firstUserMessageForTitle: string;
  resume: boolean;
  retryOf?: string | null;
  subagent: TurnSubagentParam;
  parentAgentId: string | null;
}

function runTitleGenInBackground(
  deps: TurnRunnerDeps,
  chatId: string,
  shouldGenerate: boolean,
  firstUserMessage: string,
): void {
  if (!shouldGenerate) {
    console.log('[local-backend] title-gen skip', {
      chatId,
      reason: 'shouldGenerate=false',
    });
    return;
  }
  void (async () => {
    const startedAt = Date.now();
    console.log('[local-backend] title-gen start (background)', {
      chatId,
      firstMessagePreview: firstUserMessage.slice(0, 60),
    });
    try {
      const result = await generateChatTitle(firstUserMessage, {
        perAttemptTimeoutMs: 60000,
      });
      const elapsedMs = Date.now() - startedAt;
      if (result.usedFallback) {
        console.log('[local-backend] title-gen fallback', {
          chatId,
          elapsedMs,
          title: result.title,
        });
        return;
      }
      const store = deps.getStore();
      const fresh = await store.getChat(chatId);
      if (!fresh) {
        console.log('[local-backend] title-gen skip', {
          chatId,
          reason: 'chat-gone',
        });
        return;
      }
      if (fresh.titleSource === 'user' || (fresh.title && fresh.title !== '新对话')) {
        console.log('[local-backend] title-gen skip', {
          chatId,
          reason: fresh.titleSource === 'user' ? 'user-title' : 'user-changed-title',
          currentTitle: fresh.title,
        });
        return;
      }
      const updated = await store.updateChat(chatId, {
        title: result.title,
        titleSource: 'auto',
      });
      if (!updated) {
        console.warn('[local-backend] title-gen write failed', { chatId });
        return;
      }
      console.log('[local-backend] title-gen ok', {
        chatId,
        elapsedMs,
        title: updated.title,
      });
      deps.broadcast?.('chat-title-updated', {
        chatId,
        title: updated.title,
      });
    } catch (err) {
      console.warn('[local-backend] title-gen failed', { chatId, err });
    }
  })();
}

async function publishSuggestedReplies(
  deps: TurnRunnerDeps,
  chatId: string,
  messageId: string,
  suggestions: string[],
): Promise<void> {
  if (suggestions.length === 0) return;
  try {
    await deps.getStore().patchMessageMetadata(chatId, messageId, {
      suggestedReplies: suggestions,
    });
  } catch (err) {
    console.warn('[local-backend] suggested-replies persist failed', {
      chatId,
      messageId,
      err,
    });
  }
  deps.broadcast?.('suggested-replies', { chatId, messageId, suggestions });
}

function runSuggestedRepliesInBackground(
  deps: TurnRunnerDeps,
  args: {
    chatId: string;
    messageId: string;
    userText: string;
    assistantText: string;
    completionStatus: string;
  },
): void {
  const { chatId, messageId, userText, assistantText, completionStatus } = args;
  if (completionStatus === 'cancelled' || completionStatus === 'failed') return;
  if (!assistantText.trim()) return;

  void (async () => {
    try {
      const result = await generateSuggestedReplies(userText, assistantText, {
        perAttemptTimeoutMs: 60_000,
      });
      await publishSuggestedReplies(deps, chatId, messageId, result.suggestions);
    } catch (err) {
      console.warn('[local-backend] suggested-replies failed', { chatId, err });
    }
  })();
}

function runMemoryExtractionInBackground(
  deps: TurnRunnerDeps,
  args: {
    chatId: string;
    messageId: string;
    userText: string;
    assistantText: string;
    completionStatus: string;
    executedActions: ReadonlyArray<Record<string, unknown>>;
    store: ScopedStore;
    principal?: Principal;
    redactor?: { hasSecrets: boolean; redactString: (raw: string) => string } | null;
  },
): void {
  void (async () => {
    try {
      const chatRow = await args.store.getChat(args.chatId);
      if (!chatRow || chatRow.forkedFrom) return;
      const chatProject = await deps.resolveChatProject(args.chatId);
      const workspaceId = chatProject?.folderPath ?? 'default';
      const result = await autoExtractTurnMemory({
        memoryStore: new MemoryStore(args.store),
        chatId: args.chatId,
        turnId: args.messageId,
        workspaceId,
        hasBoundProject: Boolean(chatProject),
        principal: args.principal,
        isFork: Boolean(chatRow.forkedFrom),
        userText: args.userText,
        assistantText: args.assistantText,
        completionStatus: args.completionStatus,
        executedActions: args.executedActions,
        redactor: args.redactor,
      });
      if (result.saved.length === 0) return;
      await args.store.patchMessageMetadata(args.chatId, args.messageId, {
        savedMemories: result.saved,
      });
      deps.broadcast?.('memory:saved', {
        chatId: args.chatId,
        messageId: args.messageId,
        savedMemories: result.saved,
      });
    } catch (err) {
      console.warn('[local-backend] memory auto-extractor failed', {
        chatId: args.chatId,
        err,
      });
    }
  })();
}

/**
 * Executes a sidecar-hosted CoreLoop turn, translates wire notifications into
 * the host SSE contract, persists outcomes and traces, and schedules post-turn
 * background tasks.
 */
export async function executeCoreLoopTurn(
  deps: TurnRunnerDeps,
  args: CoreLoopTurnArgs,
): Promise<StreamResult> {
  const {
    chatId,
    systemPrompt,
    messages,
    skillContext,
    activeGoalObjective,
    polluted,
    turnTools,
    toolPolicy,
    chatMode,
    payload,
    emit,
    signal,
    shouldGenerateTitle,
    firstUserMessageForTitle,
    resume,
    retryOf,
    subagent,
    parentAgentId,
  } = args;
  const store = deps.getStore();
  const supervisor = getSidecarSupervisor();
  if (!supervisor) {
    emit(sse('error', { message: 'coreloop enabled but sidecar is not running' }));
    return { status: 503 };
  }

  const turnLlm = await deps.settingsForTurn(payload);
  const settings = turnLlm.settings;
  const turnConnectionId = turnLlm.connectionId;
  const PLACEHOLDER_MODELS = new Set(['default', 'auto', '', 'undefined', 'null']);
  const rawModel = typeof payload.model === 'string' ? payload.model.trim() : '';
  const overrideModel = PLACEHOLDER_MODELS.has(rawModel) ? undefined : rawModel;
  const rawEffort =
    typeof payload.reasoningEffort === 'string' ? payload.reasoningEffort.trim() : '';
  const reasoningEffort = rawEffort || undefined;

  const chatProject = await deps.resolveChatProject(chatId);
  const workspaceRoot = chatProject
    ? chatProject.folderPath
    : await deps.resolveChatWorkspaceRoot(chatId);
  const resolvedExecPolicy = clampExecPolicy(
    parseExecPolicy(payload.execPolicy),
    getResolvedHostTools(),
  );
  const policyRoots = chatProject
    ? ensureWritableRoots([
        chatProject.folderPath,
        ...(chatProject.sourceFolders ?? []),
      ])
    : ['<chat_workspace>'];
  const execSandbox = buildExecSandbox(
    ensureWritableRoots([
      ...collectPackExecWritableRoots(chatId),
      ...listChatGrantedDirectories(chatId),
      workspaceRoot,
      ...(chatProject?.sourceFolders ?? []),
      ensureCodeScratchDir(),
    ]),
    { policy: resolvedExecPolicy },
  );

  const approval = resolveTurnApproval();

  let assistantText = '';
  let streamedText = '';
  let attemptBlockStart = 0;
  let retrying = false;
  let turnPasses = 0;
  let turnRetries = 0;
  let retriedThisTurn = false;
  const directThisTurn = false;
  const executedActions: Array<Record<string, unknown>> = [];
  const timeline: PersistedTurnBlock[] = [];
  const children: Array<Record<string, unknown>> = [];
  let completionStatus: string = 'completed';
  let completionReason = '';
  let failureInfo: TurnFailureInfo | undefined;
  let turnDiagnostics: Record<string, unknown> | undefined;
  let outcomeTraceId: string | undefined;
  let sidecarLost = false;
  let turnUsage: CoreLoopTurnOutcome['usage'];
  const passTraceIds: string[] = [];
  const autoContinueMax = resolveAutoContinueMax(process.env.STEERABLE_AUTO_CONTINUE);
  let autoContinuations = 0;

  await store.setTurnActive(chatId);
  const live = registerLiveStream(chatId, { executedActions, timeline, children });
  live.notify = () => {
    emit(sseData({ type: 'executed_actions', actions: [...executedActions] }));
  };
  const packObservers = beginPackTurnObservers({
    chatId,
    broadcast: deps.broadcast ?? undefined,
  });
  const turnStartedAtMs = Date.now();
  const turnFileRoots = ensureWritableRoots([
    ...collectPackExecWritableRoots(chatId),
    ...listChatGrantedDirectories(chatId),
    workspaceRoot,
    ...(chatProject?.sourceFolders ?? []),
  ]);

  try {
    const coreLoopOptions: StreamCoreLoopTurnOptions = {
      supervisor,
      chatId,
      recordId: (await store.getChatRecordId(chatId)) ?? undefined,
      systemPrompt,
      messages,
      resume,
      budgetTokens: coreLoopBudgetTokensFromEnv(),
      tools: turnTools,
      worldState: buildWorldState({
        mode: chatMode,
        permissions: {
          approval: approval ? 'host' : 'off',
          sandbox: {
            enabled: execSandbox.enabled,
            writableRoots: execSandbox.writableRoots,
            network: execSandbox.network,
          },
        },
        skills: skillContext
          ? { conditions: skillContext.conditions, exclude: skillContext.exclude }
          : undefined,
        extra: {
          ...collectPackWorldState(chatId),
          ...(activeGoalObjective
            ? {
                activeGoal: {
                  objective: activeGoalObjective,
                  hint: 'Continue advancing toward this objective until achieved; update via goal_set when complete.',
                },
              }
            : {}),
          ...(polluted
            ? {
                historyWarning:
                  'Prior assistant turns contained simulated tool calls or deferred-execution prose; issue real tool_calls instead of imitating them.',
              }
            : {}),
        },
      }),
      skills: skillContext
        ? {
            ...skillContext,
            roots: listSkillRoots(),
          }
        : undefined,
      provider: sidecarWireProvider(settings.provider),
      model: overrideModel || settings.model,
      reasoningEffort,
      ...(productConfigDirectConnection() ? { directConnection: true } : {}),
      ...(() => {
        const broker = getActiveEgressBroker();
        const hit =
          broker &&
          settings.provider !== 'ollama' &&
          egressBrokerOwnsCredential(settings.baseUrl, settings.apiKey);
        return hit
          ? {
              baseUrl: (settings.baseUrl as string).replace(/^https:/, 'http:'),
              apiKey: undefined,
            }
          : { baseUrl: settings.baseUrl, apiKey: settings.apiKey };
      })(),
      temperature: settings.temperature,
      compat:
        !usesOpenAiCompatExtras(settings.provider) || !settings.compat
          ? undefined
          : { ...settings.compat },
      presets:
        !usesOpenAiCompatExtras(settings.provider) || !settings.presets
          ? undefined
          : (settings.presets as Record<string, unknown>),
      antiHallucination: resolveAntiHallucinationPolicy(settings),
      toolContext: {
        mode: chatMode,
        chatId,
        ...(toolPolicy.mode === 'all' ? {} : { toolPolicy }),
      },
      execSandbox,
      approval: approval
        ? {
            ...approval,
            execPolicy: resolvedExecPolicy,
            writableRoots: turnFileRoots,
            policyRoots,
            pathBase: workspaceRoot,
            pendingReconciliations: await (async () => {
              const allRecs = await ensurePhase9Store(store).listPendingReconciliations(
                chatId,
                { includeResolved: true },
              );
              const blocking: Record<string, string> = {};
              for (const rec of allRecs) {
                if (
                  (rec.status === 'pending' || rec.status === 'confirmed_executed') &&
                  !(rec.toolName in blocking)
                ) {
                  blocking[rec.toolName] = rec.id;
                }
              }
              return blocking;
            })(),
          }
        : undefined,
      subagent,
      ...(resolveTurnOrchestration(payload)
        ? { orchestration: resolveTurnOrchestration(payload) }
        : {}),
      signal,
      onText: (delta) => {
        assistantText += delta;
        appendTimelineDelta(timeline, 'text', delta);
        live.content = assistantText;
        streamedText += delta;
        emit(sseData({ content: delta }));
      },
      onRestart: () => {
        if (streamedText) {
          assistantText = assistantText.slice(0, assistantText.length - streamedText.length);
          streamedText = '';
        }
        retrying = false;
        live.content = assistantText;
        dropAttemptBlocks(timeline, attemptBlockStart);
        attemptBlockStart = timeline.length;
        emit(
          sseData({
            type: 'stream_restart',
            content: assistantText,
            blocks: timeline,
          }),
        );
      },
      onReasoning: (delta) => {
        appendTimelineDelta(timeline, 'reasoning', delta);
        emit(sseData({ type: 'reasoning', content: delta }));
      },
      onToolStart: (call) => {
        for (const observer of packObservers) {
          observer.onToolStart?.({ tool: call.tool, arguments: call.arguments });
        }
        executedActions.push({
          id: call.id,
          tool: call.tool,
          mode: chatMode,
          arguments: call.arguments,
          view: presentToolCall(call.tool, call.arguments),
          threw: false,
        });
        syncTimelineTools(timeline, executedActions);
        emit(sseData({ type: 'executed_actions', actions: [...executedActions] }));
      },
      onToolAction: (action: CoreLoopToolAction) => {
        const idx = action.id
          ? executedActions.findIndex((row) => row.id === action.id)
          : -1;
        const replay = action.tool === 'ask_user' ? deps.takeAskReplay(args.chatId) : undefined;
        const result = replay ? storedAskResult(replay) : action.result;
        const row = {
          id: action.id,
          tool: action.tool,
          mode: chatMode,
          arguments: action.arguments,
          view: presentToolCall(action.tool, action.arguments, result),
          result,
          success: action.success,
          error: action.error,
          durationMs: action.durationMs,
          ...(action.sandbox ? { sandbox: action.sandbox } : {}),
          ...(action.approval ? { approval: action.approval } : {}),
          threw: false,
        };
        if (idx >= 0) executedActions[idx] = row;
        else executedActions.push(row);
        syncTimelineTools(timeline, executedActions);
        emit(sseData({ type: 'executed_actions', actions: [...executedActions] }));
        for (const observer of packObservers) {
          void observer.onToolSettled?.();
        }
      },
      onNotice: (kind, notice) => {
        const retry = readRetryNotice(notice);
        if (retry) {
          retrying = true;
          retriedThisTurn = true;
          turnRetries += 1;
          emit(sseData({ type: 'turn_retry', ...retry }));
        }
        if (kind === 'budget_exhausted') {
          const budgetKind =
            typeof notice?.budget === 'string' ? notice.budget : undefined;
          emit(
            sseData({
              type: 'budget_exhausted',
              budget: { kind: budgetKind },
              message: budgetKind ? `budget_exhausted: ${budgetKind}` : 'budget_exhausted',
            }),
          );
          return;
        }
        if (kind === 'round_end' || isRoundBoundaryHook(notice)) {
          sealLastTimelineBlock(timeline);
          emit(
            sseData({
              type: 'completion',
              status: 'executing',
              ...(typeof notice?.round === 'number' ? { round: notice.round } : {}),
            }),
          );
        }
      },
      onChildEvent: (event) => {
        const lifecycle: Record<string, unknown> = {
          kind: event.kind,
          childId: event.childId,
          atMs: Date.now(),
          ...(event.task !== undefined ? { task: event.task } : {}),
          ...(event.depth !== undefined ? { depth: event.depth } : {}),
          ...(event.status !== undefined ? { status: event.status } : {}),
          ...(event.error !== undefined ? { error: event.error } : {}),
          ...(event.profile !== undefined ? { profile: event.profile } : {}),
          ...(event.recordId !== undefined ? { recordId: event.recordId } : {}),
          ...(event.usage !== undefined ? { usage: event.usage } : {}),
          ...(event.intro !== undefined ? { intro: event.intro } : {}),
        };
        children.push(lifecycle);
        emit(sseData({ type: 'orchestration_child', ...lifecycle }));
      },
    };

    const { pass: finalOutcome, continuations: finalContinuations } =
      await driveWithAutoContinue({
        max: autoContinueMax,
        isAborted: () => signal?.aborted === true,
        progressSnapshot: () => executedActions.length + assistantText.length,
        runPass: (continuationsUsed) =>
          streamCoreLoopTurn(
            continuationsUsed === 0
              ? coreLoopOptions
              : { ...coreLoopOptions, resume: true, messages: [] },
          ),
        afterPass: async (outcome) => {
          if (outcome.traceId) passTraceIds.push(outcome.traceId);
          turnPasses += 1;
          if (outcome.usage) {
            try {
              const usageConnectionId =
                turnConnectionId ??
                (isProductLlmLocked()
                  ? null
                  : (await store.getLlmSettingsDocument?.())?.defaultConnectionId ?? null);
              await store.recordUsageEvent({
                chatId,
                kind: 'chat',
                provider: settings.provider,
                model: overrideModel || settings.model,
                connectionId: usageConnectionId,
                promptTokens:
                  outcome.usage.promptTokens + (outcome.usage.childPromptTokens ?? 0),
                completionTokens:
                  outcome.usage.completionTokens + (outcome.usage.childCompletionTokens ?? 0),
                totalTokens:
                  outcome.usage.totalTokens + (outcome.usage.childTotalTokens ?? 0),
                cachedPromptTokens: outcome.usage.cachedPromptTokens,
                costUsd: outcome.usage.costUsd ?? null,
                usageNote: (outcome.usage.unknownUsageChildren ?? 0) > 0 ? 'partial' : null,
              });
            } catch (usageErr) {
              console.warn('[local-backend] record usage event failed', usageErr);
            }
          }
        },
        onContinuation: (pass, max) => {
          sealLastTimelineBlock(timeline);
          emit(sseData({ type: 'completion', status: 'executing' }));
          console.log('[local-backend] coreloop budget exhausted — auto-continuing', {
            chatId,
            pass,
            max: Number.isFinite(max) ? max : 'unlimited',
          });
        },
      });
    completionStatus = finalOutcome.status;
    if (!failureInfo && finalOutcome.failure) {
      failureInfo = finalOutcome.failure;
    }
    turnDiagnostics = finalOutcome.diagnostics;
    completionReason = mapEmptyTurnCompletionReason(
      failureInfo?.errorKind,
      finalOutcome.reason ?? '',
    );
    outcomeTraceId = finalOutcome.traceId;
    autoContinuations = finalContinuations;
    sidecarLost = finalOutcome.sidecarLost === true;
    turnUsage = finalOutcome.usage;
    if (completionStatus === 'failed') {
      if (!failureInfo && completionReason) {
        const fallbackKind = classifyErrorMessage(completionReason);
        if (fallbackKind !== 'unknown') {
          failureInfo = { errorKind: fallbackKind };
        }
      }
      if (failureInfo) {
        failureInfo = {
          ...failureInfo,
          provider: failureInfo.provider || settings.provider,
          model: failureInfo.model || overrideModel || settings.model,
        };
      }
      if (completionReason) {
        emit(
          sse('error', {
            message: completionReason,
            ...(failureInfo ? { failure: failureInfo } : {}),
            ...(outcomeTraceId ? { traceId: outcomeTraceId } : {}),
          }),
        );
      }
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      completionStatus = 'cancelled';
      completionReason = retrying ? 'aborted_during_retry' : 'aborted_by_user';
    } else {
      completionStatus = 'failed';
      completionReason = err instanceof Error ? err.message : String(err);
      failureInfo = readTurnFailureInfo(err);
      if (!failureInfo && completionReason) {
        const fallbackKind = classifyErrorMessage(completionReason);
        if (fallbackKind !== 'unknown') {
          failureInfo = { errorKind: fallbackKind };
        }
      }
    }
    const failureTraceId = (err as { traceId?: unknown })?.traceId;
    if (typeof failureTraceId === 'string' && failureTraceId) {
      outcomeTraceId = failureTraceId;
      passTraceIds.push(failureTraceId);
    }
    if (completionStatus === 'failed') {
      emit(
        sse('error', {
          message: completionReason,
          ...(failureInfo ? { failure: failureInfo } : {}),
          ...(outcomeTraceId ? { traceId: outcomeTraceId } : {}),
        }),
      );
    }
  }

  try {
    const usageConnectionId =
      turnConnectionId ??
      (isProductLlmLocked()
        ? null
        : (await store.getLlmSettingsDocument?.())?.defaultConnectionId ?? null);
    await store.recordUsageEvent({
      chatId,
      kind: 'turn',
      provider: settings.provider,
      model: overrideModel || settings.model,
      connectionId: usageConnectionId,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      outcome:
        completionStatus === 'failed' || completionStatus === 'interrupted'
          ? 'failed'
          : completionStatus === 'cancelled'
            ? 'cancelled'
            : 'completed',
      failureKind: completionStatus === 'failed' ? (failureInfo?.errorKind ?? 'unknown') : null,
      attempts: turnPasses + turnRetries || null,
      retried: retriedThisTurn,
      usedDirect: directThisTurn || productConfigDirectConnection(),
    });
  } catch (reliabilityErr) {
    console.warn('[local-backend] record turn outcome failed', reliabilityErr);
  }

  let telemetryForTurn: Awaited<ReturnType<typeof store.getTelemetrySettings>> = null;
  try {
    telemetryForTurn = await store.getTelemetrySettings();
  } catch (telemetryReadErr) {
    console.warn('[local-backend] read telemetry settings failed', telemetryReadErr);
  }
  if (telemetryEnabled(telemetryForTurn) && telemetryForTurn?.endpoint) {
    void supervisor
      ?.call(
        'metrics.export',
        {
          endpoint: telemetryForTurn.endpoint.replace(/\/v1\/traces$/, '/v1/metrics'),
          serviceName: telemetryForTurn.serviceName,
          samples: [
            {
              outcome:
                completionStatus === 'failed' || completionStatus === 'interrupted'
                  ? 'failed'
                  : completionStatus === 'cancelled'
                    ? 'cancelled'
                    : 'completed',
              ...(completionStatus === 'failed'
                ? { failureKind: failureInfo?.errorKind ?? 'unknown' }
                : {}),
              attempts: turnPasses + turnRetries,
              retried: retriedThisTurn,
              usedDirect: directThisTurn || productConfigDirectConnection(),
            },
          ],
        },
        { timeoutMs: 10_000 },
      )
      .catch((err) => {
        console.warn('[local-backend] telemetry metrics export failed', err);
      });
  }

  const durationMs = turnDurationMs(
    (await store.getTurnActive(chatId))?.startedAt,
    Date.now(),
  );
  let turnFiles: Awaited<ReturnType<typeof collectTurnFiles>> = [];
  try {
    turnFiles = await collectTurnFiles({
      roots: turnFileRoots,
      sinceMs: turnStartedAtMs,
      actions: executedActions,
      projectRoot: workspaceRoot,
      finalText: assistantText,
    });
  } catch (turnFilesErr) {
    console.warn('[local-backend] collect turn files failed', turnFilesErr);
  }
  freezeTimelineReasoning(timeline);

  const activeSec = getTurnSecurityContext(chatId);
  const safeAssistantText = activeSec?.redactor.hasSecrets
    ? activeSec.redactor.redactString(assistantText)
    : assistantText;
  const savedMemories = extractSavedMemoriesFromActions(executedActions);
  const rawAssistantMeta = {
    completionStatus,
    completionReason,
    executedActions,
    timeline,
    mode: chatMode,
    coreloop: true,
    traceId: outcomeTraceId,
    ...(parentAgentId ? { agentId: parentAgentId } : {}),
    ...(children.length > 0 ? { orchestrationChildEvents: children } : {}),
    ...(durationMs != null ? { durationMs } : {}),
    ...(autoContinuations > 0 ? { autoContinuations } : {}),
    ...(turnFiles.length > 0 ? { turnFiles } : {}),
    ...(savedMemories.length > 0 ? { savedMemories } : {}),
    ...(turnConnectionId ? { llmConnectionId: turnConnectionId } : {}),
    ...(turnUsage ? { usage: turnUsage } : {}),
    ...(failureInfo ? { failure: failureInfo } : {}),
    ...(turnDiagnostics ? { diagnostics: turnDiagnostics } : {}),
    ...(retryOf ? { retryOf } : {}),
  };
  const safeAssistantMeta = activeSec?.redactor.hasSecrets
    ? activeSec.redactor.redactUnknown(rawAssistantMeta)
    : rawAssistantMeta;
  const assistant = sidecarLost
    ? null
    : await store.addMessage(
        chatId,
        'assistant',
        safeAssistantText,
        JSON.stringify(safeAssistantMeta),
      );
  if (!sidecarLost) {
    try {
      await recordInsightTurn(store, {
        chatId,
        mode: chatMode,
        modelId: overrideModel || settings.model,
        completionStatus,
        durationMs,
        toolNames: executedActions,
        userText: firstUserMessageForTitle,
        assistantText,
      });
    } catch (insightErr) {
      console.warn('[insights] turn record failed', insightErr);
    }
  }
  if (!sidecarLost) await store.clearTurnActive(chatId);
  removeLiveStream(chatId);

  const telemetry = await store.getTelemetrySettings();
  for (const [index, traceId] of passTraceIds.entries()) {
    const passStatus =
      index === passTraceIds.length - 1 ? completionStatus : 'budget_exhausted';
    try {
      const fetched = await supervisor.call<{
        trace?: Record<string, unknown>;
        spans?: unknown[];
        events?: unknown[];
        eventsTotal?: number;
        eventsTruncated?: boolean;
      }>('trace.fetch', { traceId }, { timeoutMs: traceFetchTimeoutMs() });
      const sidecarTrace = fetched.trace ?? {};
      if (fetched.eventsTruncated) {
        console.warn('[local-backend] coreloop trace truncated for storage', {
          chatId,
          traceId,
          eventsReturned: (fetched.events ?? []).length,
          eventsTotal: fetched.eventsTotal,
        });
      }
      const traceDurationMs =
        typeof sidecarTrace.durationMs === 'number' ? sidecarTrace.durationMs : null;
      const rawTracePayload = {
        coreloop: true,
        trace: sidecarTrace,
        spans: fetched.spans ?? [],
        events: fetched.events ?? [],
        ...(fetched.eventsTruncated
          ? {
              eventsTruncated: true,
              eventsTotal: fetched.eventsTotal,
            }
          : {}),
      };
      const safeTracePayload = activeSec?.redactor.hasSecrets
        ? activeSec.redactor.redactUnknown(rawTracePayload)
        : rawTracePayload;
      await store.saveTrace({
        id: traceId,
        chatId,
        messageId: assistant?.id ?? null,
        startedAtMs: traceDurationMs != null ? Date.now() - traceDurationMs : Date.now(),
        durationMs: traceDurationMs,
        status: passStatus,
        payload: safeTracePayload,
      });
    } catch (err) {
      console.warn('[local-backend] coreloop trace persist failed', {
        chatId,
        traceId,
        passStatus,
        pass: index + 1,
        of: passTraceIds.length,
        err: err instanceof Error ? err.message : String(err),
      });
    }

    if (telemetryEnabled(telemetry) && telemetry) {
      void supervisor
        .call(
          'trace.export',
          {
            traceId,
            endpoint: telemetry.endpoint,
            privacyMode: telemetry.privacyMode,
            serviceName: telemetry.serviceName,
          },
          { timeoutMs: 10_000 },
        )
        .catch((err) => {
          console.warn('[local-backend] telemetry trace export failed', err);
        });
    }
  }

  if (turnFiles.length > 0) {
    emit(sseData({ type: 'turn_files', files: turnFiles }));
  }
  if (turnUsage) {
    emit(sseData({ type: 'turn_usage', usage: turnUsage }));
  }
  if (assistant) {
    emit(
      sseData({
        type: 'message_id',
        messageId: assistant.id,
        ...(typeof assistant.messageMetadata === 'string' && assistant.messageMetadata
          ? { messageMetadata: assistant.messageMetadata }
          : {}),
      }),
    );
  }
  emit('data: [DONE]\n\n');
  runTitleGenInBackground(deps, chatId, shouldGenerateTitle, firstUserMessageForTitle);
  if (assistant) {
    runSuggestedRepliesInBackground(deps, {
      chatId,
      messageId: assistant.id,
      userText: firstUserMessageForTitle,
      assistantText,
      completionStatus,
    });
    if (chatMode !== 'plan' && savedMemories.length === 0) {
      runMemoryExtractionInBackground(deps, {
        chatId,
        messageId: assistant.id,
        userText: firstUserMessageForTitle,
        assistantText,
        completionStatus,
        executedActions,
        store: activeSec?.store ?? store,
        principal: activeSec?.principal,
        redactor: activeSec?.redactor ?? null,
      });
    }
  }
  if (payload.trigger !== 'schedule' && payload.trigger !== 'hook_stop' && !sidecarLost) {
    if (completionStatus === 'failed') {
      void deps
        .getHookRunner()
        .runNotification({
          chatId,
          workspaceRoot,
          kind: 'turn_failed',
          title: 'Turn failed',
          message: completionReason || 'Turn failed',
        })
        .catch(() => {});
    }
  }
  return {
    status: 200,
    turn: {
      completionStatus,
      madeProgress: executedActions.length > 0 || assistantText.length > 0,
      assistantText: safeAssistantText,
      workspaceRoot,
    },
  };
}

import type { ChatMessage } from "@steerable/agent-protocol";
import type { ChatMode } from "@/components/chat/ChatInput";
import type { ExecutedAction } from "@/components/chat/ExecutedActionsCard";
import type { ChildInfo } from "@/components/chat/OrchestrationChildrenCard";
import { mergeSessionChildren } from "@/components/chat/orchestration-children-model";
import { readPersistedDurationMs } from "@/components/chat/elapsed";
import { parseTurnFiles, type TurnFile } from "@/components/chat/turn-files";
import { parseTurnBlocks, type TurnBlock } from "@/components/chat/turn-timeline";
import { parseTurnUsage, type TurnUsage } from "@/components/chat/turn-usage";
import type { ExecPolicy } from "@/lib/exec-policy";
import { getHostBridge, hasHostBridge } from "@/lib/host-bridge";
import type { LocalChatMessage, SavedMemoryNotice } from "@/lib/local-api";
import { readOrchestrationSetting } from "@/lib/orchestration-settings";

export type ChatMessageWithMetadata = ChatMessage & LocalChatMessage;

export interface ComposerTurnSettings {
  execPolicy: ExecPolicy;
  mode: ChatMode;
  modelOverride: string | null;
  connectionId: string | null;
  effortOverride: string | null;
}

export interface MemorySettingsTarget {
  scope?: "user" | "workspace" | "tenant";
  scopeId?: string;
}

/**
 * `GET /api/v2/chats/:id/messages` returns rows in `createdAt DESC` (latest
 * first) with tie-breakers arranged so reversing to ascending order places
 * the user turn before the assistant response within the same timestamp.
 *
 * Always normalize persisted rows through this helper before passing them to
 * `useChatStream`, both during initial hydration and after turn-completion
 * refreshes. New streaming messages are appended by `useChatStream` at the end.
 */
export function chronological(messages: ChatMessage[] | undefined): ChatMessage[] {
  if (!messages || messages.length === 0) return [];
  return [...messages].reverse();
}

export function buildMemorySettingsUrl(target?: MemorySettingsTarget): string {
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

export function mergeSavedMemoriesJson(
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

export function stampContinuedMetadataJson(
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

/**
 * Queued follow-ups and fallback turns after a failed steer bypass normal
 * composer submission. Attach the current composer sandbox policy, mode,
 * model overrides, and orchestration configuration when opening the stream.
 * If the turn input explicitly carries `metadata.mode` (for example from a
 * `/plan` command or a home-page handoff), preserve that explicit mode.
 */
export function applyComposerTurnSettings<T extends { metadata?: Record<string, unknown> }>(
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
  // Pass the structured orchestration object so user-configured depth and
  // concurrency limits reach the backend runtime.
  metadata.orchestration = readOrchestrationSetting();
  return { ...input, metadata };
}

export function extractPersistedActions(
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

export function extractPersistedTimelines(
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

export function extractPersistedDurations(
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

export function extractPersistedTurnFiles(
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

/** Hydrate per-turn token and cost usage from persisted assistant metadata. */
export function extractPersistedTurnUsage(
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
 * Merge sub-agent registry entries into the hydrated orchestration map after
 * a restart. Registry rows record which children were spawned even if the
 * process terminated before the final assistant message was persisted. When
 * the registry endpoint is unavailable, fall back to event-derived children.
 */
export async function mergeRegistryChildren(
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
    // Keep event-derived children when the registry index cannot be read.
    return persisted;
  }
}

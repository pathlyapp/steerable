import { createContext, useContext } from 'react';
import {
  extractLatestProposedPlan,
  type ParsedProposedPlan,
} from '@steerable/agent-protocol';
import { clampWebChatMode, getWebChatModes, type ChatModeId } from './host-tools';

const CHAT_MODE_SESSION_STORAGE_KEY = 'steerable:chat-mode-by-id:v1';
const DISMISSED_PLANS_STORAGE_KEY = 'steerable:dismissed-plan-msgs:v1';
const MAX_STORED_ENTRIES = 100;

function readSessionMap(): Record<string, ChatModeId> {
  if (typeof sessionStorage === 'undefined') return {};
  try {
    const raw = sessionStorage.getItem(CHAT_MODE_SESSION_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, ChatModeId> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === 'plan' || v === 'agent') {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeSessionMap(map: Record<string, ChatModeId>): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    const entries = Object.entries(map);
    const trimmed =
      entries.length > MAX_STORED_ENTRIES
        ? Object.fromEntries(entries.slice(entries.length - MAX_STORED_ENTRIES))
        : map;
    sessionStorage.setItem(CHAT_MODE_SESSION_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota errors in private browsing contexts.
  }
}

function extractMessageMode(messageMetadata: unknown): ChatModeId | null {
  if (!messageMetadata) return null;
  try {
    const parsed =
      typeof messageMetadata === 'string'
        ? (JSON.parse(messageMetadata) as Record<string, unknown>)
        : (messageMetadata as Record<string, unknown>);
    if (parsed?.mode === 'plan') return 'plan';
    if (parsed?.mode === 'agent') return 'agent';
  } catch {
    // Ignore malformed historical metadata.
  }
  return null;
}

/**
 * Resolve the initial chat mode for a specific `chatId` without cross-chat leakage.
 * New chats always default to `'agent'`; existing chats restore their session-scoped
 * selection or infer from the latest persisted user message metadata.
 */
export function readChatModeForSession(
  chatId: string,
  messages?: ReadonlyArray<{ role: string; messageMetadata?: unknown }>,
): ChatModeId {
  if (chatId) {
    const map = readSessionMap();
    const saved = map[chatId];
    if (saved) return clampWebChatMode(saved);
  }
  if (messages && messages.length > 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]!;
      if (msg.role !== 'user') continue;
      const msgMode = extractMessageMode(msg.messageMetadata);
      return clampWebChatMode(msgMode ?? 'agent');
    }
  }
  return clampWebChatMode('agent');
}

export function writeChatModeForSession(chatId: string, mode: ChatModeId): void {
  if (!chatId) return;
  const map = readSessionMap();
  map[chatId] = clampWebChatMode(mode);
  writeSessionMap(map);
}

export function clearChatModeStoreForTests(): void {
  if (typeof sessionStorage === 'undefined') return;
  sessionStorage.removeItem(CHAT_MODE_SESSION_STORAGE_KEY);
  sessionStorage.removeItem(DISMISSED_PLANS_STORAGE_KEY);
}

function readDismissedSet(): Set<string> {
  if (typeof sessionStorage === 'undefined') return new Set();
  try {
    const raw = sessionStorage.getItem(DISMISSED_PLANS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string'));
  } catch {
    return new Set();
  }
}

export function isPlanMessageDismissed(chatId: string, messageId: string): boolean {
  if (!chatId || !messageId) return false;
  return readDismissedSet().has(`${chatId}:${messageId}`);
}

export function dismissPlanMessage(chatId: string, messageId: string): void {
  if (!chatId || !messageId || typeof sessionStorage === 'undefined') return;
  try {
    const current = Array.from(readDismissedSet());
    const key = `${chatId}:${messageId}`;
    if (!current.includes(key)) current.push(key);
    const trimmed =
      current.length > MAX_STORED_ENTRIES
        ? current.slice(current.length - MAX_STORED_ENTRIES)
        : current;
    sessionStorage.setItem(DISMISSED_PLANS_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota errors.
  }
}

export interface ParsedModeSlashCommand {
  targetMode: ChatModeId;
  remainder: string;
}

/**
 * Parse built-in `/plan` and `/agent` composer commands:
 * - `/plan` -> switch to Plan mode without sending
 * - `/plan off` -> switch to Agent mode without sending
 * - `/plan <goal>` -> switch to Plan mode and submit `<goal>` in Plan mode
 * - `/agent` -> switch to Agent mode without sending
 * - `/agent <task>` -> switch to Agent mode and submit `<task>` in Agent mode
 */
export function parseModeSlashCommand(rawText: string): ParsedModeSlashCommand | null {
  if (!getWebChatModes().includes('plan')) return null;
  const trimmed = rawText.trim();
  const planMatch = trimmed.match(/^\/plan(?:\s+([\s\S]*))?$/i);
  if (planMatch) {
    const rest = (planMatch[1] ?? '').trim();
    if (rest.toLowerCase() === 'off') {
      return { targetMode: 'agent', remainder: '' };
    }
    return { targetMode: 'plan', remainder: rest };
  }
  const agentMatch = trimmed.match(/^\/agent(?:\s+([\s\S]*))?$/i);
  if (agentMatch) {
    const rest = (agentMatch[1] ?? '').trim();
    return { targetMode: 'agent', remainder: rest };
  }
  return null;
}

export type ParsedMemorySlashCommand =
  | { kind: 'open-settings' }
  | { kind: 'propose'; content: string }
  | { kind: 'missing-content' };

/**
 * Parse built-in `/memory` and `/refine` composer commands:
 * - `/memory` -> open long-term memory settings without spending an LLM turn
 * - `/memory <rule>` -> propose `<rule>` directly into long-term memory
 * - `/refine <rule>` -> propose `<rule>` directly into long-term memory
 * - `/refine` (empty) -> report missing content without sending to LLM
 */
export function parseMemorySlashCommand(rawText: string): ParsedMemorySlashCommand | null {
  const trimmed = rawText.trim();
  const memoryMatch = trimmed.match(/^\/memory(?:\s+([\s\S]*))?$/i);
  if (memoryMatch) {
    const rest = (memoryMatch[1] ?? '').trim();
    return rest ? { kind: 'propose', content: rest } : { kind: 'open-settings' };
  }
  const refineMatch = trimmed.match(/^\/refine(?:\s+([\s\S]*))?$/i);
  if (refineMatch) {
    const rest = (refineMatch[1] ?? '').trim();
    return rest ? { kind: 'propose', content: rest } : { kind: 'missing-content' };
  }
  return null;
}

export interface ActionablePlanState {
  messageId: string;
  plan: ParsedProposedPlan;
  contextUsedPercent: number | null;
}

export function resolveActionablePlan(input: {
  chatId: string;
  messages: ReadonlyArray<{
    id: string;
    role: string;
    content: string;
    messageMetadata?: unknown;
  }>;
  isStreaming: boolean;
  interrupted?: boolean;
  dismissedIds?: ReadonlySet<string>;
  contextUsedPercent?: number | null;
}): ActionablePlanState | null {
  const { chatId, messages, isStreaming, interrupted = false, dismissedIds, contextUsedPercent = null } =
    input;
  if (isStreaming || interrupted || messages.length === 0) return null;
  if (!getWebChatModes().includes('plan')) return null;

  const lastMessage = messages[messages.length - 1]!;
  if (lastMessage.role !== 'assistant' || !lastMessage.content) return null;

  if (dismissedIds?.has(lastMessage.id) || isPlanMessageDismissed(chatId, lastMessage.id)) {
    return null;
  }

  // Skip turns that recorded a terminal failure or user cancellation in metadata.
  if (lastMessage.messageMetadata) {
    try {
      const meta =
        typeof lastMessage.messageMetadata === 'string'
          ? (JSON.parse(lastMessage.messageMetadata) as Record<string, unknown>)
          : (lastMessage.messageMetadata as Record<string, unknown>);
      if (
        meta?.turnFailure ||
        meta?.stopped === true ||
        meta?.status === 'failed' ||
        meta?.status === 'cancelled'
      ) {
        return null;
      }
    } catch {
      // Ignore malformed metadata.
    }
  }

  const plan = extractLatestProposedPlan(lastMessage.content);
  if (!plan || !plan.complete) return null;

  return {
    messageId: lastMessage.id,
    plan,
    contextUsedPercent,
  };
}

export interface PlanActionContextValue {
  actionable: ActionablePlanState | null;
  onExecuteInPlace: () => void;
  onExecuteInFreshChat?: (planMarkdown: string) => void;
  onDismiss: (messageId: string) => void;
}

export const PlanActionContext = createContext<PlanActionContextValue | null>(null);
export const CurrentMessageIdContext = createContext<string | null>(null);

export function usePlanActionContext(): PlanActionContextValue | null {
  return useContext(PlanActionContext);
}

export function useCurrentMessageId(): string | null {
  return useContext(CurrentMessageIdContext);
}

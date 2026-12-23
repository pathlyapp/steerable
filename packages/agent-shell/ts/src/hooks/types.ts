/**
 * User-level and trusted-project lifecycle Hooks (Phase 23B R6.1).
 *
 * Supports declarative hooks across five lifecycle points:
 * - `SessionStart`: before a chat turn begins
 * - `PreToolUse`: before a host tool executes (can veto/block or rewrite input)
 * - `PostToolUse`: after a host tool settles (can run formatters or append context)
 * - `Stop`: when an agent turn completes (can request bounded verification follow-up)
 * - `Notification`: when a background/scheduled turn finishes or an alert fires
 */

export const HOOK_EVENT_NAMES = [
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'Notification',
] as const;

export type HookEventName = (typeof HOOK_EVENT_NAMES)[number];

export interface CommandHookAction {
  id?: string;
  type: 'command';
  /** Shell command to execute; event JSON is written to stdin. */
  command: string;
  /** Optional tool pattern for PreToolUse / PostToolUse (e.g. `local_write_file|local_edit_file` or `mcp__*`). */
  matcher?: string;
  /** Per-hook timeout in milliseconds (default 15000, clamped 500..60000). */
  timeoutMs?: number;
  enabled?: boolean;
}

export interface McpHookAction {
  id?: string;
  type: 'mcp';
  /** Registered MCP server name or serverKey (optional if `tool` is already `mcp__<srv>__<tool>`). */
  server?: string;
  /** MCP tool name or full `mcp__<serverKey>__<toolName>` token. */
  tool: string;
  /** Optional tool pattern for PreToolUse / PostToolUse. */
  matcher?: string;
  /** Static arguments merged with `{ hookEvent }` when calling the MCP tool. */
  arguments?: Record<string, unknown>;
  /** Per-hook timeout in milliseconds (default 15000, clamped 500..60000). */
  timeoutMs?: number;
  enabled?: boolean;
}

export type HookAction = CommandHookAction | McpHookAction;

export type HooksMap = Partial<Record<HookEventName, HookAction[]>>;

export interface HooksConfigDocument {
  version: 1;
  /** Maximum consecutive PreToolUse/Stop vetoes in one turn before loop guard trips (default 5, clamped 1..10). */
  maxConsecutiveBlocks?: number;
  hooks: HooksMap;
}

export interface ProjectHooksInspection {
  path: string;
  exists: boolean;
  trusted: boolean;
  loaded: boolean;
  skippedUntrusted: boolean;
  hookCount: number;
  error?: string;
}

export interface HookEventPayload {
  event: HookEventName;
  chatId?: string;
  projectId?: string | null;
  workspaceRoot?: string | null;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolResponse?: unknown;
  toolSuccess?: boolean;
  assistantText?: string;
  completionStatus?: string;
  notification?: {
    kind: string;
    title: string;
    message: string;
    sourceId?: string;
  };
  timestamp: string;
}

export interface HookRunResult {
  blocked: boolean;
  capReached?: boolean;
  reason?: string;
  additionalContext?: string;
  updatedInput?: Record<string, unknown>;
  executedCount: number;
  errors: string[];
}

/**
 * Model-facing memory tools (`memory_search`, `memory_read`, `memory_propose`)
 * with hard Subagent / Fork write prohibition (Phase 9 R8-2 & R8-3).
 */
import { LOCAL_DEFAULT_PRINCIPAL, type Principal } from '../auth/index.js';
import { RejectedBeforeEffectError } from '../sidecar/rejected-before-effect.js';
import type { MemoryScopeKind } from '../storage/fde-types.js';
import type { ScopedStore } from '../storage/scoped-store.js';
import { notifyCrossSessionMemoryMutation, recordMidSessionMemoryDelta } from './injector.js';
import {
  MemoryPatchAmbiguousError,
  MemoryPatchNotFoundError,
  MemoryStore,
} from './store.js';

export const MEMORY_SEARCH_TOOL_NAME = 'memory_search';
export const MEMORY_READ_TOOL_NAME = 'memory_read';
export const MEMORY_PROPOSE_TOOL_NAME = 'memory_propose';
export const MEMORY_PATCH_TOOL_NAME = 'memory_patch';
export const MEMORY_REMOVE_TOOL_NAME = 'memory_remove';

export const MEMORY_WRITE_TOOL_NAME_SET = new Set<string>([
  MEMORY_PROPOSE_TOOL_NAME,
  MEMORY_PATCH_TOOL_NAME,
  MEMORY_REMOVE_TOOL_NAME,
]);

export const MEMORY_TOOL_NAME_SET = new Set<string>([
  MEMORY_SEARCH_TOOL_NAME,
  MEMORY_READ_TOOL_NAME,
  MEMORY_PROPOSE_TOOL_NAME,
  MEMORY_PATCH_TOOL_NAME,
  MEMORY_REMOVE_TOOL_NAME,
]);

export interface SavedMemoryNoticeItem {
  readonly refinementId: string;
  readonly scope: MemoryScopeKind;
  readonly scopeId: string;
  readonly summary: string;
}

export function summarizeMemoryContent(raw: string): string {
  const firstLine = raw
    .split('\n')
    .map((line) => line.trim().replace(/^[-*+]\s+/, ''))
    .find((line) => line.length > 0) ?? raw.trim();
  return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
}

function extractBalancedJsonObjectAfterKey(
  text: string,
  key: string,
): Record<string, unknown> | null {
  const needle = `"${key}"`;
  const found = text.indexOf(needle);
  if (found < 0) return null;
  const colon = text.indexOf(':', found + needle.length);
  if (colon < 0) return null;
  let start = colon + 1;
  while (start < text.length && /\s/.test(text[start])) start += 1;
  if (text[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1)) as unknown;
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function resolveMemoryRefFromActionResult(result: unknown): Record<string, unknown> | null {
  if (typeof result === 'string' && result) {
    try {
      const parsed = JSON.parse(result) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return resolveMemoryRefFromActionResult(parsed);
      }
    } catch {
      // CoreLoop truncates resultPreview at 300 chars; `_savedMemory` sits at the front.
      return (
        extractBalancedJsonObjectAfterKey(result, '_savedMemory') ??
        extractBalancedJsonObjectAfterKey(result, 'refinement')
      );
    }
    return null;
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const rawResult = result as Record<string, unknown>;
  const inner =
    rawResult.data && typeof rawResult.data === 'object' && !Array.isArray(rawResult.data)
      ? (rawResult.data as Record<string, unknown>)
      : rawResult;
  if (inner.success === false) return null;
  if (inner._savedMemory && typeof inner._savedMemory === 'object') {
    return inner._savedMemory as Record<string, unknown>;
  }
  if (inner.refinement && typeof inner.refinement === 'object') {
    return inner.refinement as Record<string, unknown>;
  }
  return null;
}

export function extractSavedMemoriesFromActions(
  executedActions: ReadonlyArray<Record<string, unknown>>,
): SavedMemoryNoticeItem[] {
  const out: SavedMemoryNoticeItem[] = [];
  const seen = new Set<string>();
  for (const action of executedActions) {
    if (action.tool !== MEMORY_PROPOSE_TOOL_NAME || action.success === false) continue;
    const ref = resolveMemoryRefFromActionResult(action.result);
    const refinementId = typeof ref?.id === 'string' ? ref.id : '';
    if (!refinementId || seen.has(refinementId)) continue;
    seen.add(refinementId);
    const scope: MemoryScopeKind =
      ref?.scope === 'workspace' || ref?.scope === 'tenant' ? ref.scope : 'user';
    const scopeId = typeof ref?.scopeId === 'string' && ref.scopeId ? ref.scopeId : 'default';
    const args =
      action.arguments && typeof action.arguments === 'object'
        ? (action.arguments as Record<string, unknown>)
        : null;
    const rawContent = typeof args?.content === 'string' ? args.content : '';
    out.push({
      refinementId,
      scope,
      scopeId,
      summary: summarizeMemoryContent(rawContent) || refinementId,
    });
  }
  return out;
}

export const MEMORY_TOOL_SCHEMAS = [
  {
    name: MEMORY_SEARCH_TOOL_NAME,
    description: 'Search user, workspace, and tenant memory notes by keyword.',
    mode: 'read' as const,
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
      },
    },
  },
  {
    name: MEMORY_READ_TOOL_NAME,
    description: 'Read MEMORY.md or a specific topic note (`topics/<name>.md`) from memory.',
    mode: 'read' as const,
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['user', 'workspace', 'tenant'] },
        topic: { type: 'string' },
      },
    },
  },
  {
    name: MEMORY_PROPOSE_TOOL_NAME,
    description:
      'Propose saving a durable user preference, workflow rule, or reusable project lesson into long-term memory.',
    mode: 'local' as const,
    approval: {
      category: 'memory',
      label: { en: 'Memory', zh: '记忆' },
    },
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: {
        scope: { type: 'string', enum: ['user', 'workspace', 'tenant'] },
        content: { type: 'string' },
        turnId: { type: 'string' },
        toolCallId: { type: 'string' },
      },
    },
  },
  {
    name: MEMORY_PATCH_TOOL_NAME,
    description:
      'Edit an existing long-term memory entry in place by replacing a unique substring (`old_text`) in MEMORY.md or topics/<topic>.md.',
    mode: 'local' as const,
    approval: {
      category: 'memory',
      label: { en: 'Memory', zh: '记忆' },
    },
    inputSchema: {
      type: 'object',
      required: ['old_text', 'content'],
      properties: {
        scope: { type: 'string', enum: ['user', 'workspace', 'tenant'] },
        old_text: { type: 'string' },
        content: { type: 'string' },
        topic: { type: 'string' },
      },
    },
  },
  {
    name: MEMORY_REMOVE_TOOL_NAME,
    description:
      'Remove an obsolete long-term memory entry by unique substring (`old_text`) and record its hash as revoked so auto-extraction will not revive it.',
    mode: 'local' as const,
    approval: {
      category: 'memory',
      label: { en: 'Memory', zh: '记忆' },
    },
    inputSchema: {
      type: 'object',
      required: ['old_text'],
      properties: {
        scope: { type: 'string', enum: ['user', 'workspace', 'tenant'] },
        old_text: { type: 'string' },
        topic: { type: 'string' },
      },
    },
  },
];

export interface MemoryToolExecContext {
  readonly store: ScopedStore;
  readonly chatId?: string;
  readonly workspaceId?: string;
  readonly principal?: Principal;
  readonly isSubagent?: boolean;
  readonly isFork?: boolean;
}

export async function executeMemoryTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: MemoryToolExecContext,
): Promise<unknown> {
  const memoryStore = new MemoryStore(ctx.store);
  const principal = ctx.principal ?? LOCAL_DEFAULT_PRINCIPAL;

  if (toolName === MEMORY_SEARCH_TOOL_NAME) {
    const hits = await memoryStore.search({
      query: String(args.query ?? ''),
      workspaceId: ctx.workspaceId,
      principal,
    });
    return { success: true, hits };
  }

  if (toolName === MEMORY_READ_TOOL_NAME) {
    const scope: MemoryScopeKind =
      args.scope === 'tenant' || args.scope === 'workspace' ? args.scope : 'user';
    const scopeId =
      scope === 'workspace'
        ? ctx.workspaceId || 'default'
        : scope === 'tenant'
          ? principal.tenantId
          : principal.id;
    if (typeof args.topic === 'string' && args.topic.trim()) {
      const content = await memoryStore.readTopic({
        scope,
        scopeId,
        principal,
        topicName: args.topic.trim(),
      });
      return content !== null
        ? { success: true, scope, topic: args.topic.trim(), content }
        : { success: false, error: `Topic "${args.topic.trim()}" not found.` };
    }
    const doc = await memoryStore.readDocument({ scope, scopeId, principal });
    return {
      success: true,
      scope,
      contentMarkdown: doc.contentMarkdown,
      topics: doc.topics,
    };
  }

  if (toolName === MEMORY_PROPOSE_TOOL_NAME) {
    // Hard invariant (T-MEM-08): subagents & forked chats may read inherited snapshots, never write!
    if (ctx.isSubagent || ctx.isFork) {
      return {
        success: false,
        error: 'subagent_memory_write_forbidden',
        effect: 'none',
      };
    }
    const mode = await memoryStore.getPermissionMode();
    if (mode === 'off') {
      return {
        success: false,
        error: 'memory_disabled',
        effect: 'none',
      };
    }

    const scope: MemoryScopeKind =
      args.scope === 'tenant' || args.scope === 'workspace' ? args.scope : 'user';
    const scopeId =
      scope === 'workspace'
        ? ctx.workspaceId || 'default'
        : scope === 'tenant'
          ? principal.tenantId
          : principal.id;
    const content = String(args.content ?? '').trim();
    if (!content) {
      return { success: false, error: 'content is required', effect: 'none' };
    }

    const res = await memoryStore.proposeRefinement({
      scope,
      scopeId,
      principal,
      content,
      evidence: {
        chatId: ctx.chatId || 'local',
        turnId: typeof args.turnId === 'string' && args.turnId ? args.turnId : 'turn_current',
        ...(typeof args.toolCallId === 'string' ? { toolCallId: args.toolCallId } : {}),
      },
    });
    if (!res.accepted) {
      return {
        success: false,
        reason: res.reason,
        effect: 'none',
        ...(res.conflictDraft ? { conflictDraft: res.conflictDraft } : {}),
      };
    }
    const docAfter = await memoryStore.readDocument({ scope, scopeId, principal });
    notifyCrossSessionMemoryMutation({
      scope,
      scopeId,
      nextMarkdown: docAfter.contentMarkdown,
      originChatId: ctx.chatId,
    });
    recordMidSessionMemoryDelta(
      ctx.chatId,
      `saved ${scope} paragraph ${res.meta.id}`,
    );
    return {
      _savedMemory: {
        id: res.meta.id,
        scope,
        scopeId,
      },
      success: true,
      event: mode === 'ask' ? 'memory_approval_requested' : 'memory_saved',
      refinement: res.meta,
    };
  }

  if (toolName === MEMORY_PATCH_TOOL_NAME || toolName === MEMORY_REMOVE_TOOL_NAME) {
    if (ctx.isSubagent || ctx.isFork) {
      return {
        success: false,
        error: 'subagent_memory_write_forbidden',
        effect: 'none',
      };
    }
    const mode = await memoryStore.getPermissionMode();
    if (mode === 'off') {
      return {
        success: false,
        error: 'memory_disabled',
        effect: 'none',
      };
    }
    const scope: MemoryScopeKind =
      args.scope === 'tenant' || args.scope === 'workspace' ? args.scope : 'user';
    const scopeId =
      scope === 'workspace'
        ? ctx.workspaceId || 'default'
        : scope === 'tenant'
          ? principal.tenantId
          : principal.id;
    const oldText = String(args.old_text ?? '');
    const topic = typeof args.topic === 'string' && args.topic.trim() ? args.topic.trim() : undefined;

    try {
      if (toolName === MEMORY_PATCH_TOOL_NAME) {
        const content = String(args.content ?? '');
        const patched = await memoryStore.patchMemory({
          scope,
          scopeId,
          principal,
          oldText,
          content,
          topic,
          sourceChatId: ctx.chatId ?? null,
        });
        if (!patched.topic) {
          notifyCrossSessionMemoryMutation({
            scope,
            scopeId: patched.scopeId,
            nextMarkdown: patched.contentMarkdown,
            originChatId: ctx.chatId,
          });
        }
        return {
          success: true,
          event: mode === 'ask' ? 'memory_approval_requested' : 'memory_saved',
          scope,
          scopeId: patched.scopeId,
          topic: patched.topic,
          bytesUsed: patched.bytesUsed,
          maxBytes: patched.maxBytes,
          linesUsed: patched.linesUsed,
          maxLines: patched.maxLines,
          contentSha256: patched.contentSha256,
        };
      }

      const removed = await memoryStore.removeMemory({
        scope,
        scopeId,
        principal,
        oldText,
        topic,
        sourceChatId: ctx.chatId ?? null,
      });
      if (!removed.topic) {
        notifyCrossSessionMemoryMutation({
          scope,
          scopeId: removed.scopeId,
          nextMarkdown: removed.contentMarkdown,
          originChatId: ctx.chatId,
        });
      }
      return {
        success: true,
        event: mode === 'ask' ? 'memory_approval_requested' : 'memory_saved',
        scope,
        scopeId: removed.scopeId,
        topic: removed.topic,
        revokedHash: removed.revokedHash,
        contentSha256: removed.contentSha256,
      };
    } catch (err) {
      if (err instanceof MemoryPatchNotFoundError) {
        return { success: false, code: err.code, error: err.message, effect: 'none' };
      }
      if (err instanceof MemoryPatchAmbiguousError) {
        return {
          success: false,
          code: err.code,
          error: err.message,
          matchCount: err.matchCount,
          effect: 'none',
        };
      }
      if (err instanceof RejectedBeforeEffectError) {
        const extra = err as unknown as Record<string, unknown>;
        return {
          success: false,
          code: err.code,
          error: err.message,
          effect: 'none',
          ...(typeof extra.overflowBytes === 'number' ? { overflowBytes: extra.overflowBytes } : {}),
          ...(typeof extra.overflowLines === 'number' ? { overflowLines: extra.overflowLines } : {}),
        };
      }
      throw err;
    }
  }

  return { success: false, error: `Unknown memory tool: ${toolName}` };
}

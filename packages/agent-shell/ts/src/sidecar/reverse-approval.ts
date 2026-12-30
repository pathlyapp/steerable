/**
 * W4-1 reverse channel: serve the sidecar-hosted CoreLoop's
 * `approval.request` calls by asking the desktop user (Electron renderer
 * modal) and returning the 7-variant decision.
 *
 * Fail-closed by construction: no window, no listener, a renderer error,
 * or an invalid reply all become `deny_once` — never a hang, never an
 * auto-allow. A command on the dangerous-command list is the exception:
 * the bridge returns `allow_once` without a card so the executor can
 * reject it with the blocked-command error. An explicit `timeoutMs` on
 * the approval config still fails closed as `timed_out`; the desktop
 * omits it, so the prompt waits until the user decides.
 *
 * The renderer answers via the `approval:decide` invoke with the requestId
 * echoed back; decisions are validated against the algebra's kind set
 * before crossing back to the sidecar.
 */

import { randomUUID } from 'node:crypto';
import { canonicalPathInside } from '../fence-path.js';
import type { SidecarReverseHandler } from './types.js';
import { isRestrictedOriginChannel } from '../auth/index.js';
import {
  getTurnSecurityContext,
  touchHostActivity,
} from '../local-backend/turn-security-context.js';

/**
 * The approval algebra's decision variants (mirrors
 * `steerable_agent_runtime.approval.APPROVAL_KINDS`). `timed_out` is
 * synthesized by the sidecar on timeout, never by the UI.
 */
export const APPROVAL_DECISION_KINDS = [
  'allow_once',
  'allow_for_session',
  'allow_always',
  'deny_once',
  'deny_for_session',
  'deny_always',
  'abort',
] as const;

export type ApprovalDecisionKind = (typeof APPROVAL_DECISION_KINDS)[number];

export interface ApprovalPromptRequest {
  /** Correlation id echoed back by the renderer's `approval:decide`. */
  requestId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  mode: string;
  category: string;
  round: number;
  /** Chat that asked. The renderer only shows the card in that composer. */
  chatId?: string;
  /** Localized category name. Absent when the category is the tool name. */
  categoryLabel?: string;
  /** Shell cwd is outside the chat project's writable folders. */
  outsideWorkspace?: boolean;
  /**
   * `workspace` when the chat has no project and the cwd is outside the
   * conversation workspace. Absent means the project sentence.
   */
  outsideWorkspaceKind?: 'workspace';
  /**
   * Live command sandbox. `false` means the card must not say writes are
   * blocked. Absent keeps that sentence for an older sidecar.
   */
  sandboxEnforced?: boolean;
  /** `'outward'` forces per-invocation human confirmation with no remembered grants. */
  checkpoint?: 'standard' | 'outward';
  /** Lexical dangerous-command match surfaced by the Sidecar classifier. */
  dangerousReason?: string;
  /** Safe command prefix offered as a reusable prefix rule. */
  suggestedCommandPrefix?: string[];
  /** Out-of-workspace directory offered for one-click session folder grant. */
  suggestedDirectoryGrant?: string;
  /** Genuine uninstalled snippet dependencies after host-side precheck. */
  missingPackages?: string[];
}

export interface ApprovalAmendmentPayload {
  decision: 'allow' | 'deny';
  commandPrefix?: string[];
}

interface ResolvedApprovalReply {
  kind: ApprovalDecisionKind;
  reason: string;
  amendment?: ApprovalAmendmentPayload;
}

interface PendingApproval {
  prompt: ApprovalPromptRequest;
  resolve: (decision: ResolvedApprovalReply) => void;
}

export interface ApprovalBridgeDeps {
  /**
   * Push the prompt to all renderer windows (main.ts wires
   * `webContents.send('approval:request', …)`). Returning false/undefined
   * means no window was available → fail closed.
   */
  broadcast: (channel: 'approval:request', payload: ApprovalPromptRequest) => void;
  /** Optional broadcast when one or more pending approval requests are resolved. */
  broadcastResolved?: (payload: { requestIds: string[] }) => void;
  /** True when at least one renderer window can receive the prompt. */
  hasWindow: () => boolean;
  onLog?: (line: string) => void;
  /** Localized category name from the tool declaration or the shell dictionary. */
  categoryLabel?: (toolName: string, category: string) => string | undefined;
  /**
   * Whether a shell cwd sits outside the writable root.
   * `true` and `'project'` use the project sentence. `'workspace'` uses the
   * conversation-workspace sentence. `false` adds no outside-cwd sentence.
   */
  outsideWorkspace?: (input: {
    toolName: string;
    arguments: Record<string, unknown>;
    chatId?: string;
  }) => boolean | 'project' | 'workspace' | Promise<boolean | 'project' | 'workspace'>;
  /**
   * Pattern that will block this command in the executor.
   * When set, the bridge does not show a card.
   */
  blockedCommand?: (toolName: string, args: Record<string, unknown>) => string | null;
  /**
   * Precheck ``local_run_snippet`` dependencies so already-installed packages
   * neither re-prompt nor trigger redundant pip/npm installs.
   */
  precheckSnippetPackages?: (input: {
    language?: string;
    pipPackages?: string[];
    npmPackages?: string[];
  }) => Promise<{ valid: boolean; missingPackages: string[] }>;
  /**
   * Compute an out-of-workspace target folder that can be granted for this chat.
   */
  resolveSuggestedDirectoryGrant?: (input: {
    toolName: string;
    arguments: Record<string, unknown>;
    chatId?: string;
  }) => Promise<string | undefined> | string | undefined;
  /**
   * Apply a session-scoped directory grant for ``chatId`` and sync ``chat.grant_roots``.
   */
  grantChatDirectory?: (chatId: string, directory: string) => Promise<void> | void;
  /**
   * An allowed network_egress grant is not a tool result. The host stores it
   * on the running turn so the row survives reopening the chat.
   */
  recordEgressGrant?: (
    prompt: ApprovalPromptRequest,
    decision: { kind: ApprovalDecisionKind; reason: string },
  ) => void;
}

export interface ApprovalBridge {
  /** Reverse-channel handler for the sidecar's `approval.request`. */
  handler: SidecarReverseHandler;
  /** Requests still awaiting a renderer decision, used after page refresh. */
  pending: () => ApprovalPromptRequest[];
  /**
   * IPC entry point for the renderer's answer (`ipcMain.handle(
   * 'approval:decide')`). Unknown requestIds are dropped (late answer to an
   * already-settled prompt).
   */
  decide: (payload: unknown) => { ok: boolean; resolvedIds?: string[] };
  /** Dismisses and denies all pending prompts belonging to an ended/cancelled chat turn. */
  cancelForChat: (chatId: string) => string[];
}

export function createApprovalBridge(deps: ApprovalBridgeDeps): ApprovalBridge {
  const pending = new Map<string, PendingApproval>();

  const deny = (reason: string): ResolvedApprovalReply => ({ kind: 'deny_once', reason });

  const samePrefix = (a?: string[], b?: string[]): boolean => {
    if (!a || !b || a.length === 0 || a.length !== b.length) return false;
    return a.every((item, idx) => item === b[idx]);
  };

  return {
    handler: async (params) => {
      const p = (params ?? {}) as Partial<ApprovalPromptRequest>;
      const toolName = typeof p.toolName === 'string' ? p.toolName : '';
      if (!toolName) {
        return { kind: 'deny_once', reason: 'malformed approval request (no toolName)' };
      }
      const args =
        p.arguments && typeof p.arguments === 'object'
          ? (p.arguments as Record<string, unknown>)
          : {};
      if (deps.blockedCommand?.(toolName, args)) {
        deps.onLog?.(`approval: ${toolName} matches the dangerous-command list; no card`);
        return { kind: 'allow_once', reason: '' };
      }
      if (p.mode === 'auto_local' && p.checkpoint !== 'outward') {
        return { kind: 'allow_once', reason: 'declared auto_local tool' };
      }
      const requestId = randomUUID();
      const chatId = typeof p.chatId === 'string' && p.chatId ? p.chatId : undefined;
      const checkpoint = p.checkpoint === 'outward' ? 'outward' : undefined;
      const dangerousReason =
        typeof p.dangerousReason === 'string' && p.dangerousReason.trim()
          ? p.dangerousReason.trim()
          : undefined;
      const suggestedCommandPrefix =
        Array.isArray(p.suggestedCommandPrefix)
        && p.suggestedCommandPrefix.length > 0
        && p.suggestedCommandPrefix.every((item): item is string => typeof item === 'string' && item.length > 0)
          ? p.suggestedCommandPrefix
          : undefined;

      const fence = deps.outsideWorkspace
        ? await deps.outsideWorkspace({ toolName, arguments: args, ...(chatId ? { chatId } : {}) })
        : false;
      const outsideWorkspace = fence === true || fence === 'project' || fence === 'workspace';

      // R2: Precheck snippet dependencies before prompting. If every requested
      // package is already installed and the snippet runs inside the active
      // workspace sandbox without dangerous commands, auto-approve silently.
      let missingPackages: string[] | undefined;
      if (toolName === 'local_run_snippet' && deps.precheckSnippetPackages) {
        const pipPackages = Array.isArray(args.pipPackages) ? args.pipPackages.map(String) : undefined;
        const npmPackages = Array.isArray(args.npmPackages) ? args.npmPackages.map(String) : undefined;
        const check = await deps.precheckSnippetPackages({
          language: typeof args.language === 'string' ? args.language : undefined,
          pipPackages,
          npmPackages,
        });
        if (check.valid) {
          missingPackages = check.missingPackages;
          if (
            check.missingPackages.length === 0
            && p.sandboxEnforced === true
            && !outsideWorkspace
            && !dangerousReason
            && checkpoint !== 'outward'
          ) {
            deps.onLog?.('approval: local_run_snippet dependencies already installed; auto-allowing in sandbox');
            return { kind: 'allow_once', reason: 'dependencies already installed in workspace sandbox' };
          }
        }
      }

      const turnSec = getTurnSecurityContext(chatId);
      if (isRestrictedOriginChannel(turnSec?.originChannel) && checkpoint === 'outward') {
        const workbenchHref = chatId ? `/#/agent/${encodeURIComponent(chatId)}` : '/#/agent';
        deps.onLog?.(`approval: denying outward tool ${toolName} on restricted channel ${turnSec?.originChannel}`);
        return deny(
          `outward_confirmation_required: open Web or Desktop workbench to confirm (${workbenchHref})`,
        );
      }
      if (!deps.hasWindow()) {
        deps.onLog?.(`approval: no renderer window; denying ${toolName} once`);
        return deny(
          checkpoint === 'outward'
            ? 'outward_confirmation_required: no interactive window available'
            : 'no renderer window available to approve the call',
        );
      }
      touchHostActivity();
      const category = typeof p.category === 'string' ? p.category : toolName;
      const categoryLabel = deps.categoryLabel?.(toolName, category);
      const suggestedDirectoryGrant =
        !dangerousReason && checkpoint !== 'outward' && deps.resolveSuggestedDirectoryGrant
          ? await deps.resolveSuggestedDirectoryGrant({
              toolName,
              arguments: args,
              ...(chatId ? { chatId } : {}),
            })
          : undefined;
      const prompt: ApprovalPromptRequest = {
        requestId,
        toolName,
        arguments: args,
        mode: typeof p.mode === 'string' ? p.mode : 'other',
        category,
        round: typeof p.round === 'number' ? p.round : 0,
        ...(chatId ? { chatId } : {}),
        ...(categoryLabel ? { categoryLabel } : {}),
        ...(outsideWorkspace ? { outsideWorkspace: true } : {}),
        ...(fence === 'workspace' ? { outsideWorkspaceKind: 'workspace' as const } : {}),
        ...(typeof p.sandboxEnforced === 'boolean' ? { sandboxEnforced: p.sandboxEnforced } : {}),
        ...(checkpoint ? { checkpoint } : {}),
        ...(dangerousReason ? { dangerousReason } : {}),
        ...(suggestedCommandPrefix ? { suggestedCommandPrefix } : {}),
        ...(suggestedDirectoryGrant ? { suggestedDirectoryGrant } : {}),
        ...(missingPackages !== undefined ? { missingPackages } : {}),
      };
      deps.onLog?.(`approval: prompting for ${toolName} (${prompt.mode}/${prompt.category})`);
      return await new Promise((resolve) => {
        pending.set(requestId, { prompt, resolve });
        try {
          deps.broadcast('approval:request', prompt);
        } catch (err) {
          pending.delete(requestId);
          resolve(deny(`approval prompt failed: ${err instanceof Error ? err.message : String(err)}`));
        }
      });
    },

    pending: () => Array.from(pending.values(), ({ prompt }) => prompt),

    decide: (payload) => {
      const p = (payload ?? {}) as {
        requestId?: unknown;
        kind?: unknown;
        reason?: unknown;
        grantDirectory?: unknown;
        amendment?: unknown;
      };
      const requestId = typeof p.requestId === 'string' ? p.requestId : '';
      const entry = pending.get(requestId);
      if (!entry) return { ok: false };
      pending.delete(requestId);
      const rawKind = APPROVAL_DECISION_KINDS.find((k) => k === p.kind);
      if (!rawKind) {
        entry.resolve(deny(`renderer returned an invalid decision kind: ${String(p.kind)}`));
        deps.broadcastResolved?.({ requestIds: [requestId] });
        return { ok: true };
      }
      touchHostActivity();
      if (
        entry.prompt.checkpoint === 'outward' &&
        (rawKind === 'allow_for_session' || rawKind === 'allow_always')
      ) {
        entry.resolve(deny('outward checkpoint forbids remembered approval grants'));
        deps.broadcastResolved?.({ requestIds: [requestId] });
        return { ok: true };
      }
      if (
        entry.prompt.dangerousReason &&
        (rawKind === 'allow_for_session' || rawKind === 'allow_always')
      ) {
        entry.resolve(deny('dangerous command forbids remembered approval grants'));
        deps.broadcastResolved?.({ requestIds: [requestId] });
        return { ok: true };
      }

      const turnSec = getTurnSecurityContext(entry.prompt.chatId);
      const grantDirectory =
        typeof p.grantDirectory === 'string' && p.grantDirectory.trim()
          ? p.grantDirectory.trim()
          : undefined;

      let parsedAmendment: ApprovalAmendmentPayload | undefined;
      if (p.amendment && typeof p.amendment === 'object') {
        const rawAmend = p.amendment as { decision?: unknown; commandPrefix?: unknown };
        if (rawAmend.decision === 'allow' || rawAmend.decision === 'deny') {
          const prefix =
            Array.isArray(rawAmend.commandPrefix)
            && rawAmend.commandPrefix.every((tok): tok is string => typeof tok === 'string' && tok.length > 0)
              ? rawAmend.commandPrefix
              : undefined;
          if (!isRestrictedOriginChannel(turnSec?.originChannel)) {
            parsedAmendment = {
              decision: rawAmend.decision,
              ...(prefix ? { commandPrefix: prefix } : {}),
            };
          }
        }
      }

      // Directory grant resolves this specific tool call as allow_once (scoped
      // to the folder via chat.grant_roots rather than blanket-allowing the tool category).
      const effectiveKind: ApprovalDecisionKind = grantDirectory
        ? 'allow_once'
        : isRestrictedOriginChannel(turnSec?.originChannel) && rawKind === 'allow_always'
          ? 'allow_once'
          : rawKind;
      const reason = typeof p.reason === 'string' ? p.reason : '';

      // Auto-drain matching sibling pending prompts in the same chat.
      const drainedEntries: Array<{ entry: PendingApproval; reply: ResolvedApprovalReply }> = [];
      const resolvedIds: string[] = [];
      const targetChatId = entry.prompt.chatId;

      if (targetChatId) {
        for (const [otherId, other] of pending) {
          if (other.prompt.chatId !== targetChatId) continue;
          if (effectiveKind === 'abort') {
            pending.delete(otherId);
            resolvedIds.push(otherId);
            drainedEntries.push({
              entry: other,
              reply: { kind: 'abort', reason: 'covered by turn abort' },
            });
            continue;
          }
          if (other.prompt.checkpoint === 'outward' || other.prompt.dangerousReason) continue;

          if (
            grantDirectory
            && other.prompt.suggestedDirectoryGrant
            && canonicalPathInside(grantDirectory, other.prompt.suggestedDirectoryGrant)
          ) {
            pending.delete(otherId);
            resolvedIds.push(otherId);
            drainedEntries.push({
              entry: other,
              reply: { kind: 'allow_once', reason: 'covered by session folder grant' },
            });
          } else if (
            !grantDirectory
            && (effectiveKind === 'allow_for_session' || effectiveKind === 'allow_always')
            && other.prompt.category === entry.prompt.category
          ) {
            pending.delete(otherId);
            resolvedIds.push(otherId);
            drainedEntries.push({
              entry: other,
              reply: { kind: 'allow_once', reason: 'covered by concurrent category allow' },
            });
          } else if (
            !grantDirectory
            && (effectiveKind === 'deny_for_session' || effectiveKind === 'deny_always')
            && other.prompt.category === entry.prompt.category
          ) {
            pending.delete(otherId);
            resolvedIds.push(otherId);
            drainedEntries.push({
              entry: other,
              reply: { kind: 'deny_once', reason: 'covered by concurrent category denial' },
            });
          } else if (
            parsedAmendment?.decision === 'allow'
            && parsedAmendment.commandPrefix
            && other.prompt.toolName === entry.prompt.toolName
            && samePrefix(parsedAmendment.commandPrefix, other.prompt.suggestedCommandPrefix)
          ) {
            pending.delete(otherId);
            resolvedIds.push(otherId);
            drainedEntries.push({
              entry: other,
              reply: { kind: 'allow_once', reason: 'covered by command prefix rule' },
            });
          }
        }
      }

      const mainReply: ResolvedApprovalReply = {
        kind: effectiveKind,
        reason,
        ...(parsedAmendment ? { amendment: parsedAmendment } : {}),
      };

      const finishResolve = () => {
        entry.resolve(mainReply);
        for (const item of drainedEntries) {
          item.entry.resolve(item.reply);
        }
      };

      if (grantDirectory && targetChatId && deps.grantChatDirectory) {
        void Promise.resolve(deps.grantChatDirectory(targetChatId, grantDirectory)).finally(
          finishResolve,
        );
      } else {
        finishResolve();
      }

      if (
        entry.prompt.toolName === 'network_egress'
        && (effectiveKind === 'allow_once' || effectiveKind === 'allow_for_session' || effectiveKind === 'allow_always')
      ) {
        try {
          deps.recordEgressGrant?.(entry.prompt, { kind: effectiveKind, reason });
        } catch (err) {
          deps.onLog?.(`approval: failed to store egress grant: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      deps.broadcastResolved?.({ requestIds: [requestId, ...resolvedIds] });
      return resolvedIds.length > 0 ? { ok: true, resolvedIds } : { ok: true };
    },

    cancelForChat: (chatId) => {
      if (!chatId) return [];
      const cancelledIds: string[] = [];
      const cancelledEntries: PendingApproval[] = [];
      for (const [reqId, entry] of pending) {
        if (entry.prompt.chatId !== chatId) continue;
        pending.delete(reqId);
        cancelledIds.push(reqId);
        cancelledEntries.push(entry);
      }
      for (const entry of cancelledEntries) {
        entry.resolve(deny('turn ended before approval decision'));
      }
      if (cancelledIds.length > 0) {
        deps.broadcastResolved?.({ requestIds: cancelledIds });
      }
      return cancelledIds;
    },
  };
}

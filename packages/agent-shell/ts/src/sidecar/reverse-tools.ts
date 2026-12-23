/**
 * A4 reverse channel: serve the sidecar-hosted CoreLoop's `tool.invoke`
 * requests by executing the tool in this process (shell / files / MCP live
 * in Electron, not in Python).
 *
 * Hard-gates critical shell commands — the TS loop only annotates them, but
 * on the CoreLoop path the framework's blocking semantics apply.
 */

import { createHash } from 'node:crypto';
import {
  normalizeToolImagePayload,
  type ToolImagePayload,
} from '../attachments/image-normalizer.js';
import { saveViewedImageSnapshot } from '../attachments.js';
import { classifyShellCommand } from './safety-patterns.js';
import { isRejectedBeforeEffectError } from './rejected-before-effect.js';
import { compactToolResultJson } from '../local-backend/context-compactor.js';
import { normalizeToolPolicy } from '../local-backend/agent-capability.js';
import {
  getTurnSecurityContext,
  touchHostActivity,
} from '../local-backend/turn-security-context.js';
import {
  LOCAL_DEFAULT_PRINCIPAL,
  isRestrictedOriginChannel,
} from '../auth/index.js';
import { ensurePhase9Store } from '../storage/fde-fallback.js';
import type { ScopedStore } from '../storage/scoped-store.js';
import type { ToolRouter } from '../tool-router.js';
import type { HookRunner } from '../hooks/runner.js';
import type { SidecarReverseHandler } from './types.js';

export interface ReverseToolDeps {
  toolRouter: ToolRouter;
  hookRunner?: HookRunner | null;
  store?: ScopedStore;
  broadcast?: (channel: string, payload: unknown) => void;
  onBlocked?: (info: { command: string; rules: string[] }) => void;
  /**
   * 项目模式：按 chatId 解析项目根（绝对路径），无绑定/已删除返回 null。
   * main.ts 注入对话可写根（项目家目录或无项目对话工作区）；未注入时
   * 项目围栏不生效（CLI/test 场景）。
   */
  resolveProjectRoot?: (chatId: string) => Promise<string | null>;
  /**
   * 额外只读根（会话附件目录、源文件夹）。只放宽读取，含各自子目录。
   */
  resolveAdditionalReadRoots?: (chatId: string) => string[] | Promise<string[]>;
  /**
   * 额外可写根（项目源文件夹）。放宽写入、编辑和命令 cwd，含各自子目录。
   * 附件目录不进这里。
   */
  resolveAdditionalWriteRoots?: (chatId: string) => string[] | Promise<string[]>;
  /**
   * 长期记忆工作区 scopeId 解析：绑定项目返回 `project.folderPath`，无项目返回 `'default'`。
   */
  resolveMemoryWorkspaceId?: (chatId: string) => string | undefined | Promise<string | undefined>;
}

/**
 * 模型上下文硬顶：喂给 sidecar 的工具结果必须待在框架逐项 10k token 断言线
 * 以下（2026-08-28 E2E 录制实锤：local_exec_shell 对 node_modules 跑
 * `grep -R` 返回了 ~68k token——终端采集的 256KiB 上限是 UI 防爆兜底，
 * 不是模型预算）。完整输出用户始终能在可见终端里看到，这里只截断喂给
 * 模型的那份。复用 context-compactor 的既有策略（8000 字符总量 /
 * 2000 单字段，最坏情况纯 CJK 约 4.8k token）。
 */
function capResultForModelContext(out: unknown): unknown {
  if (out && typeof out === 'object') {
    const record = out as Record<string, unknown>;
    const data =
      record.data && typeof record.data === 'object'
        ? (record.data as Record<string, unknown>)
        : null;
    const image = data?._image;
    if (image && typeof image === 'object') {
      const imgRecord = image as Record<string, unknown>;
      const normalizedImage =
        typeof imgRecord.b64 === 'string' && typeof imgRecord.media_type === 'string'
          ? normalizeToolImagePayload(imgRecord as unknown as ToolImagePayload)
          : image;
      const textOnly = { ...record, data: { ...data } };
      delete (textOnly.data as Record<string, unknown>)._image;
      const capped = capResultForModelContext(textOnly) as Record<string, unknown>;
      const cappedData =
        capped.data && typeof capped.data === 'object'
          ? (capped.data as Record<string, unknown>)
          : {};
      return {
        ...capped,
        data: {
          ...cappedData,
          _image:
            typeof (normalizedImage as { b64?: unknown }).b64 === 'string'
              ? {
                  b64: (normalizedImage as ToolImagePayload).b64,
                  media_type: (normalizedImage as ToolImagePayload).media_type,
                }
              : image,
        },
      };
    }
  }
  const json = JSON.stringify(out);
  if (json.length <= 8000) return out;
  return JSON.parse(compactToolResultJson(json));
}

export function createToolInvokeHandler(deps: ReverseToolDeps): SidecarReverseHandler {
  return async (params) => {
    const p = (params ?? {}) as {
      name?: string;
      arguments?: Record<string, unknown>;
      context?: {
        mode?: string;
        chatId?: string;
        workspaceRoot?: string;
        toolPolicy?: unknown;
        isSubagent?: boolean;
        childId?: string;
      } | null;
    };
    const name = typeof p.name === 'string' ? p.name : '';
    const toolArgs = p.arguments ?? {};
    if (!name) {
      return { success: false, error: 'missing tool name', effect: 'none', retryable: false, needsFollowup: false };
    }
    // Plan mode is enforced at the execution layer too, not just by tool
    // advertisement — a pseudo-recovered call could name a write tool that
    // was never advertised.
    if (p.context?.mode === 'plan') {
      const schema = deps.toolRouter.listSchemas().find((s) => s.name === name);
      if (schema && schema.mode !== 'read') {
        return {
          success: false,
          error: `blocked by plan mode: ${name} is a write tool`,
          effect: 'none',
          retryable: false,
          needsFollowup: false,
        };
      }
    }
    // 项目模式硬围栏（W4-2 接线补齐）：CoreLoop 路径此前把 projectRoot 丢
    // 了——toolContext 只带 mode，ToolRouter 的项目沙箱（cwd 收口 + 文件
    // 路径围栏）在 sidecar 驱动的回合里形同虚设。这里从 chat 绑定解析
    // 项目根并随调用上下文下发，与旧 TS 循环语义对齐。
    // 4.6b：调用方显式带 workspaceRoot（worktree 任务的隔离工作区）时
    // 优先采用——围栏根收窄到 worktree，任务摸不到主检出。
    const projectRoot =
      typeof p.context?.workspaceRoot === 'string' && p.context.workspaceRoot
        ? p.context.workspaceRoot
        : p.context?.chatId
          ? (await deps.resolveProjectRoot?.(p.context.chatId) ?? null)
          : null;
    const additionalReadRoots = p.context?.chatId
      ? await Promise.resolve(deps.resolveAdditionalReadRoots?.(p.context.chatId) ?? [])
      : [];
    const additionalWriteRoots = p.context?.chatId
      ? await Promise.resolve(deps.resolveAdditionalWriteRoots?.(p.context.chatId) ?? [])
      : [];
    if (name === 'local_exec_shell') {
      const classification = classifyShellCommand(String(toolArgs.command ?? ''));
      if (classification.severity === 'critical') {
        deps.onBlocked?.({
          command: String(toolArgs.command ?? '').slice(0, 200),
          rules: classification.matchedRules,
        });
        return {
          success: false,
          error: `blocked by shell safety policy (critical): ${classification.matchedRules.join(', ')}`,
          effect: 'none',
          retryable: false,
          needsFollowup: false,
        };
      }
    }
    // 智能体工具策略随 toolContext 下发（router 按本轮生效的智能体解析），
    // 未配置策略时不进调用上下文——那种回合的上下文与旧版逐字段一致。
    const normalizedPolicy = p.context?.toolPolicy
      ? normalizeToolPolicy(p.context.toolPolicy)
      : null;
    const toolPolicy =
      normalizedPolicy && normalizedPolicy.mode !== 'all' ? normalizedPolicy : null;
    const chatId = p.context?.chatId;
    const turnSec = getTurnSecurityContext(chatId);
    const activeStore = turnSec?.store ?? deps.store;
    const principal = turnSec?.principal ?? LOCAL_DEFAULT_PRINCIPAL;
    const originChannel = turnSec?.originChannel ?? 'web';
    const schema = deps.toolRouter.getSchemaByName?.(name);
    if (chatId && activeStore) {
      const allForChat = await ensurePhase9Store(activeStore).listPendingReconciliations(
        chatId,
        { includeResolved: true },
      );
      const latestForTool = allForChat.find((item) => item.toolName === name);
      if (
        latestForTool &&
        (latestForTool.status === 'pending' || latestForTool.status === 'confirmed_executed')
      ) {
        const reason =
          latestForTool.status === 'confirmed_executed'
            ? `reconciliation_committed: previous call to "${name}" was confirmed_succeeded (reconciliationId=${latestForTool.id}); automatic re-execution is locked.`
            : `reconciliation_required: previous call to "${name}" ended with outcome_unknown (reconciliationId=${latestForTool.id}). Confirm whether external side effects occurred before retrying.`;
        return {
          success: false,
          error: reason,
          effect: 'none',
          retryable: false,
          reconciliationId: latestForTool.id,
          needsFollowup: false,
        };
      }
    }
    if (isRestrictedOriginChannel(originChannel) && schema?.checkpoint === 'outward') {
      const workbenchHref = chatId ? `/#/agent/${encodeURIComponent(chatId)}` : '/#/agent';
      return {
        success: false,
        error: `outward_confirmation_required: tool "${name}" requires interactive confirmation in the Web or Desktop workbench (${workbenchHref})`,
        effect: 'none',
        retryable: true,
        needsFollowup: false,
        workbenchHref,
      };
    }
    const invalidMeta = toolArgs._steerable_invalid_arguments;
    if (invalidMeta && typeof invalidMeta === 'object') {
      const meta = invalidMeta as {
        truncated?: unknown;
        rawLength?: unknown;
        error?: unknown;
      };
      const truncated = meta.truncated === true;
      const rawLength = typeof meta.rawLength === 'number' ? meta.rawLength : 0;
      const parseErr = typeof meta.error === 'string' ? meta.error : 'invalid JSON';
      const code = truncated ? 'tool_arguments_truncated' : 'invalid_tool_arguments';
      const detail = truncated
        ? `tool call arguments for "${name}" were truncated before closing JSON (${rawLength} chars; ${parseErr}). Do NOT retry the same large tool call; split the output into smaller chunks/edits or write a compact generator script.`
        : `tool call arguments for "${name}" were not a valid JSON object (${parseErr}). Pass a valid JSON object matching the tool schema.`;
      return {
        success: false,
        error: `${code}: ${detail}`,
        effect: 'none',
        retryable: true,
        needsFollowup: true,
      };
    }
    if (schema?.inputSchema && typeof schema.inputSchema === 'object') {
      const schemaObj = schema.inputSchema as {
        required?: unknown;
        properties?: Record<string, { type?: string }>;
      };
      if (Array.isArray(schemaObj.required)) {
        for (const reqKey of schemaObj.required) {
          if (typeof reqKey === 'string' && toolArgs[reqKey] === undefined) {
            return {
              success: false,
              error: `schema_validation_failed: missing required argument "${reqKey}" for tool "${name}"`,
              effect: 'none',
              retryable: true,
              needsFollowup: true,
            };
          }
        }
      }
    }
    touchHostActivity();
    const activeHookRunner = deps.hookRunner ?? deps.toolRouter.hookRunner ?? null;
    let effectiveToolArgs = toolArgs;
    let preHookContext: string | undefined;
    if (activeHookRunner) {
      const preHook = await activeHookRunner.runPreToolUse({
        chatId,
        workspaceRoot: projectRoot,
        toolName: name,
        toolInput: toolArgs,
      });
      if (preHook.blocked) {
        const allowRetry = preHook.capReached !== true;
        return {
          success: false,
          error: `blocked_by_hook: ${preHook.reason ?? 'Blocked by PreToolUse lifecycle hook'}`,
          effect: 'none',
          retryable: allowRetry,
          needsFollowup: allowRetry,
        };
      }
      if (preHook.additionalContext) {
        preHookContext = preHook.additionalContext;
      }
      if (preHook.updatedInput) {
        effectiveToolArgs = preHook.updatedInput;
        if (name === 'local_exec_shell') {
          const reclass = classifyShellCommand(String(effectiveToolArgs.command ?? ''));
          if (reclass.severity === 'critical') {
            deps.onBlocked?.({
              command: String(effectiveToolArgs.command ?? '').slice(0, 200),
              rules: reclass.matchedRules,
            });
            return {
              success: false,
              error: `blocked by shell safety policy (critical): ${reclass.matchedRules.join(', ')}`,
              effect: 'none',
              retryable: false,
              needsFollowup: false,
            };
          }
        }
      }
    }

    const chatRecord =
      chatId && activeStore && typeof activeStore.getChat === 'function'
        ? await activeStore.getChat(chatId)
        : null;
    const isFork = Boolean(chatRecord?.forkedFrom);
    const isSubagent = Boolean(p.context?.isSubagent || p.context?.childId);
    const memoryWorkspaceId = chatId
      ? await Promise.resolve(deps.resolveMemoryWorkspaceId?.(chatId))
      : undefined;
    const execContext = {
      projectRoot,
      chatId,
      principal,
      originChannel,
      ...(activeStore ? { store: activeStore } : {}),
      ...(turnSec?.credentials ? { credentials: turnSec.credentials } : {}),
      ...(toolPolicy ? { toolPolicy } : {}),
      ...(additionalReadRoots.length > 0 ? { additionalReadRoots } : {}),
      ...(additionalWriteRoots.length > 0 ? { additionalWriteRoots } : {}),
      ...(memoryWorkspaceId !== undefined ? { memoryWorkspaceId } : {}),
      ...(isFork ? { isFork: true } : {}),
      ...(isSubagent ? { isSubagent: true } : {}),
    };
    const isNonIdempotent = schema?.idempotent === false;
    const recordUnknownOutcome = async (errorText: string): Promise<Record<string, unknown>> => {
      const rawArgsJson = JSON.stringify(effectiveToolArgs);
      const safeArgsJson = turnSec?.redactor.hasSecrets
        ? turnSec.redactor.redactString(rawArgsJson)
        : rawArgsJson;
      const argsDigest = createHash('sha256').update(safeArgsJson).digest('hex').slice(0, 16);
      let reconciliationId: string | undefined;
      if (chatId && activeStore) {
        const rec = await ensurePhase9Store(activeStore).createPendingReconciliation({
          chatId,
          toolName: name,
          argsDigest,
          argsPreview: safeArgsJson.slice(0, 300),
          errorDetail: errorText.slice(0, 500),
        });
        reconciliationId = rec.id;
        deps.broadcast?.('reconciliation:updated', { chatId, reconciliation: rec });
      }
      return {
        success: false,
        error: errorText.startsWith('outcome_unknown') ? errorText : `outcome_unknown: ${errorText}`,
        effect: 'unknown',
        outcomeUnknown: true,
        retryable: false,
        ...(reconciliationId ? { reconciliationId } : {}),
        needsFollowup: true,
      };
    };
    const withHookNotes = (baseOut: unknown, postContext?: string): unknown => {
      const combined = [preHookContext, postContext].filter(Boolean).join('\n\n');
      if (!combined) return baseOut;
      if (baseOut && typeof baseOut === 'object' && !Array.isArray(baseOut)) {
        const rec = baseOut as Record<string, unknown>;
        if (rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)) {
          return {
            ...rec,
            data: { ...(rec.data as Record<string, unknown>), _hookContext: combined },
          };
        }
        return { ...rec, _hookContext: combined };
      }
      return baseOut;
    };
    try {
      const rawOut = await deps.toolRouter.execute(
        { name, arguments: effectiveToolArgs },
        execContext,
      );
      const out = turnSec?.redactor.hasSecrets
        ? turnSec.redactor.redactUnknown(rawOut)
        : rawOut;
      if (
        out &&
        typeof out === 'object' &&
        (out as Record<string, unknown>).outcomeUnknown === true
      ) {
        const msg = String(
          (out as Record<string, unknown>).error ??
            `tool "${name}" returned an unknown side-effect outcome`,
        );
        return await recordUnknownOutcome(msg);
      }
      const toolSucceeded =
        out && typeof out === 'object' && 'success' in (out as Record<string, unknown>)
          ? Boolean((out as { success?: unknown }).success)
          : true;
      let postHookContext: string | undefined;
      if (activeHookRunner) {
        const postHook = await activeHookRunner.runPostToolUse({
          chatId,
          workspaceRoot: projectRoot,
          toolName: name,
          toolInput: effectiveToolArgs,
          toolResponse: out,
          toolSuccess: toolSucceeded,
        });
        if (postHook.additionalContext) {
          postHookContext = postHook.additionalContext;
        }
      }
      if (out && typeof out === 'object' && 'success' in (out as Record<string, unknown>)) {
        const annotated = withHookNotes(out, postHookContext);
        const capped = capResultForModelContext(annotated);
        if (chatId && capped && typeof capped === 'object') {
          const cappedData = (capped as { data?: unknown }).data;
          if (cappedData && typeof cappedData === 'object') {
            const rec = cappedData as Record<string, unknown>;
            const img = rec._image as { b64?: unknown; media_type?: unknown } | undefined;
            const srcPath =
              typeof rec.sourcePath === 'string'
                ? rec.sourcePath
                : typeof toolArgs.path === 'string'
                  ? toolArgs.path
                  : null;
            if (
              srcPath &&
              img &&
              typeof img.b64 === 'string' &&
              typeof img.media_type === 'string'
            ) {
              await saveViewedImageSnapshot(chatId, srcPath, {
                b64: img.b64,
                media_type: img.media_type,
              }).catch(() => {});
            }
          }
        }
        return capped;
      }
      return capResultForModelContext({ success: true, data: { value: out } });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = turnSec?.redactor.hasSecrets
        ? turnSec.redactor.redactString(rawMsg)
        : rawMsg;
      if (isRejectedBeforeEffectError(err)) {
        return {
          success: false,
          error: safeMsg,
          effect: 'none',
          retryable: err.retryable,
          needsFollowup: err.retryable,
        };
      }
      const explicitUnknown = Boolean(
        err && typeof err === 'object' && (err as { outcomeUnknown?: unknown }).outcomeUnknown === true,
      );
      if (isNonIdempotent || explicitUnknown) {
        return await recordUnknownOutcome(safeMsg);
      }
      return {
        success: false,
        error: safeMsg,
        needsFollowup: true,
      };
    }
  };
}

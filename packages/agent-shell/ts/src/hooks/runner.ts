import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { redactSubprocessText, scrubToolSubprocessEnv } from '../env-sanitizer.js';
import {
  activeHooksForEvent,
  clampHookTimeoutMs,
  clampMaxConsecutiveBlocks,
  DEFAULT_MAX_CONSECUTIVE_HOOK_BLOCKS,
  loadProjectHooksConfig,
  mergeHooksDocuments,
  readUserHooksConfig,
} from './config.js';
import type {
  CommandHookAction,
  HookAction,
  HookEventPayload,
  HookRunResult,
  HooksConfigDocument,
  McpHookAction,
} from './types.js';

const MAX_HOOK_OUTPUT_BYTES = 64 * 1024;
const MAX_ADDITIONAL_CONTEXT_CHARS = 4_000;
const MAX_STOP_CONSECUTIVE_BLOCKS = 3;

export interface McpHookInvokerInput {
  server?: string;
  tool: string;
  arguments: Record<string, unknown>;
}

export interface HookRunnerDeps {
  userDataDir?: string;
  homeDir?: string;
  includeSharedHome?: boolean;
  /** Resolve project `{ id, folderPath, trusted }` for a `chatId` (or explicit project context). */
  resolveProjectForChat?: (chatId: string) => Promise<{
    id: string;
    folderPath: string;
    trusted: boolean;
  } | null>;
  /** Invoke a registered MCP tool for `type: 'mcp'` hooks. */
  invokeMcpTool?: (
    input: McpHookInvokerInput,
  ) => Promise<{ success: boolean; text?: string; error?: string }>;
  onLog?: (line: string) => void;
}

interface ParsedHookOutput {
  blocked: boolean;
  reason?: string;
  additionalContext?: string;
  updatedInput?: Record<string, unknown>;
  error?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function clipText(text: string, maxChars: number): string {
  const clean = redactSubprocessText(text.trim());
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}…`;
}

function parseStructuredHookJson(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function interpretHookJson(rec: Record<string, unknown>, allowInputRewrite: boolean): ParsedHookOutput {
  const decision = typeof rec.decision === 'string' ? rec.decision.trim().toLowerCase() : '';
  const blocked =
    decision === 'block' ||
    decision === 'deny' ||
    rec.continue === false ||
    rec.allow === false;

  const rawReason =
    typeof rec.reason === 'string' && rec.reason.trim()
      ? rec.reason
      : typeof rec.message === 'string' && rec.message.trim()
        ? rec.message
        : typeof rec.stopReason === 'string' && rec.stopReason.trim()
          ? rec.stopReason
          : '';
  const reason = rawReason ? clipText(rawReason, 1_000) : undefined;

  const hookSpecific = asRecord(rec.hookSpecificOutput);
  const rawContext =
    typeof rec.additionalContext === 'string' && rec.additionalContext.trim()
      ? rec.additionalContext
      : typeof hookSpecific?.additionalContext === 'string' && hookSpecific.additionalContext.trim()
        ? hookSpecific.additionalContext
        : '';
  const additionalContext = rawContext
    ? clipText(rawContext, MAX_ADDITIONAL_CONTEXT_CHARS)
    : undefined;

  const candidateInput = asRecord(rec.updatedInput) ?? asRecord(hookSpecific?.updatedInput);
  const updatedInput = allowInputRewrite && candidateInput ? { ...candidateInput } : undefined;

  const hookPermDecision =
    typeof hookSpecific?.permissionDecision === 'string'
      ? hookSpecific.permissionDecision.trim().toLowerCase()
      : '';
  const hookPermReason =
    typeof hookSpecific?.permissionDecisionReason === 'string' &&
    hookSpecific.permissionDecisionReason.trim()
      ? clipText(hookSpecific.permissionDecisionReason, 1_000)
      : undefined;

  if (hookPermDecision === 'deny' || hookPermDecision === 'block') {
    return {
      blocked: true,
      reason: hookPermReason ?? reason ?? 'Blocked by lifecycle hook',
      ...(additionalContext ? { additionalContext } : {}),
    };
  }

  return {
    blocked,
    ...(blocked ? { reason: reason ?? 'Blocked by lifecycle hook' } : {}),
    ...(additionalContext ? { additionalContext } : {}),
    ...(updatedInput ? { updatedInput } : {}),
  };
}

function resolveWorkingDir(workspaceRoot?: string | null): string {
  if (workspaceRoot && workspaceRoot.trim()) {
    try {
      if (fs.statSync(workspaceRoot).isDirectory()) return workspaceRoot;
    } catch {
      // Fall back to home directory when workspace has not been materialized yet.
    }
  }
  return os.homedir();
}

async function executeCommandHook(
  action: CommandHookAction,
  payload: HookEventPayload,
  allowInputRewrite: boolean,
): Promise<ParsedHookOutput> {
  const timeoutMs = clampHookTimeoutMs(action.timeoutMs);
  const cwd = resolveWorkingDir(payload.workspaceRoot);
  const env = scrubToolSubprocessEnv(process.env, {
    STEERABLE_HOOK_EVENT: payload.event,
    ...(payload.chatId ? { STEERABLE_CHAT_ID: payload.chatId } : {}),
    ...(payload.workspaceRoot ? { STEERABLE_WORKSPACE_ROOT: payload.workspaceRoot } : {}),
    ...(payload.toolName ? { STEERABLE_TOOL_NAME: payload.toolName } : {}),
  });

  const isWin = process.platform === 'win32';
  const shellBin = isWin ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
  const shellArgs = isWin ? ['/d', '/s', '/c', action.command] : ['-c', action.command];
  const stdinJson = JSON.stringify(payload);

  return await new Promise<ParsedHookOutput>((resolve) => {
    let stdoutBuf = Buffer.alloc(0);
    let stderrBuf = Buffer.alloc(0);
    let timedOut = false;
    let settled = false;

    const finish = (out: ParsedHookOutput) => {
      if (settled) return;
      settled = true;
      resolve(out);
    };

    const child = spawn(shellBin, shellArgs, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill error on already-exited subprocess.
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBuf.length < MAX_HOOK_OUTPUT_BYTES) {
        const remaining = MAX_HOOK_OUTPUT_BYTES - stdoutBuf.length;
        stdoutBuf = Buffer.concat([stdoutBuf, chunk.subarray(0, remaining)]);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < MAX_HOOK_OUTPUT_BYTES) {
        const remaining = MAX_HOOK_OUTPUT_BYTES - stderrBuf.length;
        stderrBuf = Buffer.concat([stderrBuf, chunk.subarray(0, remaining)]);
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      finish({
        blocked: false,
        error: `Hook command failed to start: ${clipText(err.message, 400)}`,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = stdoutBuf.toString('utf8');
      const stderr = stderrBuf.toString('utf8');
      if (timedOut) {
        finish({
          blocked: false,
          error: `Hook command timed out after ${timeoutMs}ms`,
        });
        return;
      }

      const structured = parseStructuredHookJson(stdout);
      if (structured) {
        finish(interpretHookJson(structured, allowInputRewrite));
        return;
      }

      // Exit code 2 is the standard declarative hook signal for intentional veto/block.
      if (code === 2) {
        const reasonText = stderr.trim() || stdout.trim() || 'Blocked by lifecycle hook (exit 2)';
        finish({
          blocked: true,
          reason: clipText(reasonText, 1_000),
        });
        return;
      }

      if (code !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${String(code)}`;
        finish({
          blocked: false,
          error: `Hook command exited with ${String(code)}: ${clipText(detail, 400)}`,
        });
        return;
      }

      // Exit 0 with plain-text stdout on SessionStart injects bounded context;
      // on other events plain stdout is treated as informational no-op.
      if (payload.event === 'SessionStart' && stdout.trim()) {
        finish({
          blocked: false,
          additionalContext: clipText(stdout, MAX_ADDITIONAL_CONTEXT_CHARS),
        });
        return;
      }
      finish({ blocked: false });
    });

    try {
      child.stdin?.write(stdinJson);
      child.stdin?.end();
    } catch {
      // Child may exit before reading stdin; close event will handle exit status.
    }
  });
}

async function executeMcpHook(
  action: McpHookAction,
  payload: HookEventPayload,
  allowInputRewrite: boolean,
  invokeMcpTool?: HookRunnerDeps['invokeMcpTool'],
): Promise<ParsedHookOutput> {
  if (!invokeMcpTool) {
    return {
      blocked: false,
      error: `MCP hook "${action.tool}" skipped: MCP invoker unavailable`,
    };
  }
  const timeoutMs = clampHookTimeoutMs(action.timeoutMs);
  const mergedArgs: Record<string, unknown> = {
    ...(action.arguments ?? {}),
    hookEvent: payload,
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const res = await Promise.race([
      invokeMcpTool({
        server: action.server,
        tool: action.tool,
        arguments: mergedArgs,
      }),
      new Promise<{ success: boolean; text?: string; error?: string }>((resolve) => {
        timer = setTimeout(
          () => resolve({ success: false, error: `MCP hook timed out after ${timeoutMs}ms` }),
          timeoutMs,
        );
      }),
    ]);
    if (!res.success) {
      return {
        blocked: false,
        error: `MCP hook "${action.tool}" failed: ${clipText(res.error ?? 'unknown error', 400)}`,
      };
    }
    const text = res.text ?? '';
    const structured = parseStructuredHookJson(text);
    if (structured) {
      return interpretHookJson(structured, allowInputRewrite);
    }
    if (payload.event === 'SessionStart' && text.trim()) {
      return {
        blocked: false,
        additionalContext: clipText(text, MAX_ADDITIONAL_CONTEXT_CHARS),
      };
    }
    return { blocked: false };
  } catch (err) {
    return {
      blocked: false,
      error: `MCP hook "${action.tool}" threw: ${clipText(err instanceof Error ? err.message : String(err), 400)}`,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class HookRunner {
  private readonly preToolBlocksByChat = new Map<string, number>();
  private readonly stopBlocksByChat = new Map<string, number>();

  constructor(private readonly deps: HookRunnerDeps = {}) {}

  resetTurnCounters(chatId: string | undefined): void {
    if (!chatId) return;
    this.preToolBlocksByChat.delete(chatId);
    this.stopBlocksByChat.delete(chatId);
  }

  private async resolveEffectiveConfig(
    chatId?: string,
    explicitWorkspaceRoot?: string | null,
  ): Promise<{ doc: HooksConfigDocument; projectId: string | null; workspaceRoot: string | null }> {
    const userCfg = readUserHooksConfig({
      userDataDir: this.deps.userDataDir,
      homeDir: this.deps.homeDir,
      includeSharedHome: this.deps.includeSharedHome,
    });
    let projectId: string | null = null;
    let workspaceRoot: string | null = explicitWorkspaceRoot ?? null;
    let projectDoc: HooksConfigDocument = { version: 1, hooks: {} };

    if (chatId && this.deps.resolveProjectForChat) {
      try {
        const project = await this.deps.resolveProjectForChat(chatId);
        if (project) {
          projectId = project.id;
          workspaceRoot = workspaceRoot ?? project.folderPath;
          const loaded = loadProjectHooksConfig(project.folderPath, project.trusted);
          if (loaded.inspection?.skippedUntrusted) {
            this.deps.onLog?.(
              `[hooks] skipped untrusted project hooks at ${loaded.inspection.path}`,
            );
          }
          projectDoc = loaded.doc;
        }
      } catch (err) {
        this.deps.onLog?.(
          `[hooks] failed to resolve project for chat ${chatId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      doc: mergeHooksDocuments(userCfg.doc, projectDoc),
      projectId,
      workspaceRoot,
    };
  }

  private async runMatchingActions(
    actions: readonly HookAction[],
    payload: HookEventPayload,
    allowInputRewrite: boolean,
  ): Promise<HookRunResult> {
    if (actions.length === 0) {
      return { blocked: false, executedCount: 0, errors: [] };
    }

    const contexts: string[] = [];
    const errors: string[] = [];
    let currentInput: Record<string, unknown> | undefined = payload.toolInput
      ? { ...payload.toolInput }
      : undefined;
    let inputChanged = false;
    let executedCount = 0;

    for (const action of actions) {
      executedCount += 1;
      const stepPayload: HookEventPayload = currentInput
        ? { ...payload, toolInput: currentInput }
        : payload;
      const out =
        action.type === 'command'
          ? await executeCommandHook(action, stepPayload, allowInputRewrite)
          : await executeMcpHook(action, stepPayload, allowInputRewrite, this.deps.invokeMcpTool);

      if (out.error) {
        errors.push(out.error);
        this.deps.onLog?.(`[hooks] ${payload.event} error: ${out.error}`);
      }
      if (out.additionalContext) {
        contexts.push(out.additionalContext);
      }
      if (allowInputRewrite && out.updatedInput) {
        currentInput = { ...(currentInput ?? {}), ...out.updatedInput };
        inputChanged = true;
      }
      if (out.blocked) {
        return {
          blocked: true,
          reason: out.reason ?? 'Blocked by lifecycle hook',
          ...(contexts.length > 0
            ? {
                additionalContext: clipText(
                  contexts.join('\n\n'),
                  MAX_ADDITIONAL_CONTEXT_CHARS,
                ),
              }
            : {}),
          executedCount,
          errors,
        };
      }
    }

    return {
      blocked: false,
      ...(contexts.length > 0
        ? {
            additionalContext: clipText(
              contexts.join('\n\n'),
              MAX_ADDITIONAL_CONTEXT_CHARS,
            ),
          }
        : {}),
      ...(inputChanged && currentInput ? { updatedInput: currentInput } : {}),
      executedCount,
      errors,
    };
  }

  async runSessionStart(input: {
    chatId: string;
    workspaceRoot?: string | null;
  }): Promise<HookRunResult> {
    this.resetTurnCounters(input.chatId);
    const { doc, projectId, workspaceRoot } = await this.resolveEffectiveConfig(
      input.chatId,
      input.workspaceRoot,
    );
    const actions = activeHooksForEvent(doc, 'SessionStart');
    return this.runMatchingActions(
      actions,
      {
        event: 'SessionStart',
        chatId: input.chatId,
        projectId,
        workspaceRoot,
        timestamp: new Date().toISOString(),
      },
      false,
    );
  }

  async runPreToolUse(input: {
    chatId?: string;
    workspaceRoot?: string | null;
    toolName: string;
    toolInput: Record<string, unknown>;
  }): Promise<HookRunResult> {
    const { doc, projectId, workspaceRoot } = await this.resolveEffectiveConfig(
      input.chatId,
      input.workspaceRoot,
    );
    const actions = activeHooksForEvent(doc, 'PreToolUse', input.toolName);
    const res = await this.runMatchingActions(
      actions,
      {
        event: 'PreToolUse',
        chatId: input.chatId,
        projectId,
        workspaceRoot,
        toolName: input.toolName,
        toolInput: input.toolInput,
        timestamp: new Date().toISOString(),
      },
      true,
    );

    const guardKey = input.chatId ?? '__global__';
    if (!res.blocked) {
      if (res.executedCount > 0) {
        this.preToolBlocksByChat.delete(guardKey);
      }
      return res;
    }

    const limit = clampMaxConsecutiveBlocks(
      doc.maxConsecutiveBlocks ?? DEFAULT_MAX_CONSECUTIVE_HOOK_BLOCKS,
    );
    const nextCount = (this.preToolBlocksByChat.get(guardKey) ?? 0) + 1;
    this.preToolBlocksByChat.set(guardKey, nextCount);
    if (nextCount >= limit) {
      return {
        ...res,
        capReached: true,
        reason: `${res.reason ?? 'Blocked by lifecycle hook'} (consecutive PreToolUse hook block limit of ${limit} reached; do not retry blocked actions)`,
      };
    }
    return res;
  }

  async runPostToolUse(input: {
    chatId?: string;
    workspaceRoot?: string | null;
    toolName: string;
    toolInput: Record<string, unknown>;
    toolResponse: unknown;
    toolSuccess: boolean;
  }): Promise<HookRunResult> {
    const { doc, projectId, workspaceRoot } = await this.resolveEffectiveConfig(
      input.chatId,
      input.workspaceRoot,
    );
    const actions = activeHooksForEvent(doc, 'PostToolUse', input.toolName);
    return this.runMatchingActions(
      actions,
      {
        event: 'PostToolUse',
        chatId: input.chatId,
        projectId,
        workspaceRoot,
        toolName: input.toolName,
        toolInput: input.toolInput,
        toolResponse: input.toolResponse,
        toolSuccess: input.toolSuccess,
        timestamp: new Date().toISOString(),
      },
      false,
    );
  }

  async runStop(input: {
    chatId: string;
    workspaceRoot?: string | null;
    assistantText: string;
    completionStatus: string;
  }): Promise<HookRunResult> {
    const { doc, projectId, workspaceRoot } = await this.resolveEffectiveConfig(
      input.chatId,
      input.workspaceRoot,
    );
    const actions = activeHooksForEvent(doc, 'Stop');
    if (actions.length === 0) {
      return { blocked: false, executedCount: 0, errors: [] };
    }

    const maxStopBlocks = Math.min(
      MAX_STOP_CONSECUTIVE_BLOCKS,
      clampMaxConsecutiveBlocks(doc.maxConsecutiveBlocks ?? DEFAULT_MAX_CONSECUTIVE_HOOK_BLOCKS),
    );
    const used = this.stopBlocksByChat.get(input.chatId) ?? 0;
    if (used >= maxStopBlocks) {
      this.deps.onLog?.(
        `[hooks] Stop hook veto cap (${maxStopBlocks}) reached for chat ${input.chatId}; allowing turn to finish`,
      );
      return {
        blocked: false,
        capReached: true,
        executedCount: 0,
        errors: [],
      };
    }

    const res = await this.runMatchingActions(
      actions,
      {
        event: 'Stop',
        chatId: input.chatId,
        projectId,
        workspaceRoot,
        assistantText: input.assistantText,
        completionStatus: input.completionStatus,
        timestamp: new Date().toISOString(),
      },
      false,
    );
    if (res.blocked) {
      this.stopBlocksByChat.set(input.chatId, used + 1);
    } else {
      this.stopBlocksByChat.delete(input.chatId);
    }
    return res;
  }

  async runNotification(input: {
    chatId?: string;
    workspaceRoot?: string | null;
    kind: string;
    title: string;
    message: string;
    sourceId?: string;
  }): Promise<HookRunResult> {
    const { doc, projectId, workspaceRoot } = await this.resolveEffectiveConfig(
      input.chatId,
      input.workspaceRoot,
    );
    const actions = activeHooksForEvent(doc, 'Notification');
    return this.runMatchingActions(
      actions,
      {
        event: 'Notification',
        chatId: input.chatId,
        projectId,
        workspaceRoot,
        notification: {
          kind: input.kind,
          title: input.title,
          message: input.message,
          ...(input.sourceId ? { sourceId: input.sourceId } : {}),
        },
        timestamp: new Date().toISOString(),
      },
      false,
    );
  }
}

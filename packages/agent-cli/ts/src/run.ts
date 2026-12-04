import type { AgentClient } from '@steerable/agent-client';
import { classifyErrorMessage } from '@steerable/agent-protocol';
import type { SSEEvent } from '@steerable/agent-protocol';
import { getEgressPosture } from '@steerable/agent-shell/sidecar/egress-proxy';
import { resolveApiKey, type LlmSettings } from '@steerable/agent-shell/storage/llm-settings';

import { autoAnswer, decisionFor, denied, UNATTENDED_APPROVAL_REASON, type ApprovalSpec, type ApprovePolicy } from './approve.js';
import { cliText } from './copy.js';
import { EXIT_BUDGET, EXIT_CHAT_BUSY, EXIT_DENIED, EXIT_OK, EXIT_STORAGE_UPGRADE, EXIT_TURN_FAILED } from './exit-codes.js';
import { failureLines, failureReport } from './failure-text.js';
import { ruleStatusLine, type RuleContext } from './rules.js';

export interface RunRequest {
  task: string;
  chatId?: string;
  agentId?: string;
  projectId?: string;
  connectionId?: string;
  model?: string;
  files: string[];
  policy: ApprovePolicy;
  json: boolean;
  streamJson: boolean;
  timeoutMs?: number;
  /** Print stacks and log paths for failures. */
  verbose?: boolean;
}

export async function runTurn(
  client: AgentClient,
  request: RunRequest,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
  signal: AbortSignal,
): Promise<number> {
  if (request.policy === 'allow-all') {
    stderr.write(`${cliText('cli.approveAllWarning')}\n`);
  }
  let chatId = request.chatId;
  if (!chatId) {
    const created = await client.request('POST', '/api/v2/chats/new', {
      ...(request.agentId ? { agentId: request.agentId } : {}),
      ...(request.projectId ? { projectId: request.projectId } : {}),
    });
    if (created.status !== 200) {
      stderr.write(`failed to create chat (${created.status})\n`);
      return EXIT_TURN_FAILED;
    }
    chatId = (created.data as { chatId?: string }).chatId;
    if (!chatId) {
      stderr.write('failed to create chat\n');
      return EXIT_TURN_FAILED;
    }
  }
  await reportRules(client, chatId, stderr);
  const context = await runContext(client, stderr, request.connectionId, request.model);

  let exitCode = 0;
  let deniedApproval = false;
  const text: string[] = [];
  const autoAnswered: AutoAnswered[] = [];
  const printedTools = new Set<string>();
  const streamOrder: StreamOrder = { heldTools: [], pendingAnswers: [] };
  const spec: ApprovalSpec = { policy: request.policy, answerAsk: request.policy === 'allow-all' };
  const approvals = watchApprovals(client, spec, request, stdout, stderr, autoAnswered, streamOrder, () => {
    deniedApproval = true;
  });
  try {
    for await (const event of client.stream(
      `/api/v2/chats/${encodeURIComponent(chatId)}/send`,
      {
        message: messageText(request),
        ...(request.agentId ? { agentId: request.agentId } : {}),
        ...(request.connectionId ? { llmConnectionId: request.connectionId } : {}),
        ...(request.model ? { model: request.model } : {}),
      },
      signal,
    )) {
      const next = observeEvent(event, request, stdout, stderr, text, streamOrder, printedTools, context);
      if (next !== 0) exitCode = next;
    }
  } finally {
    approvals.stop();
    if (request.streamJson) flushStreamOrder(streamOrder, stdout);
  }
  if (signal.aborted && exitCode === EXIT_OK) exitCode = EXIT_TURN_FAILED;
  if (deniedApproval) exitCode = EXIT_DENIED;
  if (client.lastStatus === 409) exitCode = EXIT_CHAT_BUSY;
  if (request.json) {
    stdout.write(`${JSON.stringify({
      ok: exitCode === 0,
      chatId,
      ...(request.projectId ? { projectId: request.projectId } : {}),
      text: text.join(''),
      exitCode,
      autoAnswered,
    })}\n`);
  }
  return exitCode;
}

/**
 * Reads the settings and posture the failure text quotes, and warns once when
 * the host runs without domain-level egress control.
 *
 * The warning belongs on the first line of a run: a missing proxy means the
 * configured host allow-list is not enforced, which the user has to know
 * before trusting the turn's network behaviour.
 */
async function runContext(
  client: AgentClient,
  stderr: NodeJS.WritableStream,
  connectionId?: string,
  modelOverride?: string,
): Promise<RunContext> {
  let settings: Partial<LlmSettings> = {};
  if (connectionId) {
    const docRes = await client.request('GET', '/api/v2/local-settings/llm/connections', undefined);
    const connections =
      docRes.status === 200 && Array.isArray((docRes.data as { connections?: unknown[] })?.connections)
        ? ((docRes.data as { connections: Array<Partial<LlmSettings> & { id?: string }> }).connections)
        : [];
    const matched = connections.find((c) => c.id === connectionId);
    if (matched) settings = matched;
  }
  if (!settings.provider && !settings.model) {
    const response = await client.request('GET', '/api/v2/local-settings/llm', undefined);
    settings = (response.status === 200 ? response.data : {}) as Partial<LlmSettings>;
  }
  const resolved = resolveApiKey(settings as LlmSettings, process.env);
  const posture = getEgressPosture();
  if (posture?.notice === 'egress_proxy_missing') {
    stderr.write(`${cliText('egress.missing')}\n`);
  }
  const effectiveModel = modelOverride ?? (typeof settings.model === 'string' ? settings.model : undefined);
  return {
    providerLabel: settings.vendorId ?? settings.provider ?? '模型服务',
    host: hostOf(settings.baseUrl),
    ...(effectiveModel ? { model: effectiveModel } : {}),
    credentialSource:
      resolved.source.kind === 'env' ? 'env' : resolved.source.kind === 'config' ? 'config' : 'none',
    ...(resolved.source.kind === 'env' ? { envName: resolved.source.name } : {}),
    logPath: process.env.DEEPPATH_USER_DATA_DIR
      ? `${process.env.DEEPPATH_USER_DATA_DIR}/logs/main.log`
      : '~/.agent-shell/logs/main.log',
    completedSteps: 0,
  };
}

function hostOf(baseUrl: string | undefined): string {
  if (!baseUrl) return '';
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return baseUrl;
  }
}

async function reportRules(
  client: AgentClient,
  chatId: string,
  stderr: NodeJS.WritableStream,
): Promise<void> {
  const response = await client.request('GET', `/api/v2/chats/${encodeURIComponent(chatId)}/project-context`, undefined);
  if (response.status !== 200) return;
  const line = ruleStatusLine(response.data as RuleContext, 'cli');
  if (line) stderr.write(`${line}\n`);
}

function messageText(request: RunRequest): string {
  const lines = [request.task];
  if (request.files.length > 0) {
    lines.push('Files:');
    for (const file of request.files) lines.push(`- ${file}`);
  }
  return lines.join('\n');
}

type AutoAnswered =
  | { kind: 'approval'; toolName: string; category: string; decision: string }
  | { kind: 'ask_user'; prompt: string };

interface HeldLine {
  name: string;
  id: string;
  line: string;
  kind?: 'call' | 'actions';
  names?: string[];
  prefix?: string[];
}

/** Tool lines wait here so `auto_answered` can be written immediately before them. */
interface StreamOrder {
  heldTools: HeldLine[];
  pendingAnswers: HeldLine[];
}

function answerName(record: AutoAnswered): string {
  return record.kind === 'ask_user' ? 'ask_user' : record.toolName;
}

function writeAnswerBeforeTool(
  order: StreamOrder,
  record: AutoAnswered,
  stdout: NodeJS.WritableStream,
  streamJson: boolean,
): void {
  if (!streamJson) return;
  const name = answerName(record);
  const line = JSON.stringify({ type: 'auto_answered', ...record });
  const index = order.heldTools.findIndex((tool) => tool.name === name || tool.names?.includes(name));
  if (index < 0) {
    order.pendingAnswers.push({ name, id: '', line });
    return;
  }
  const tool = order.heldTools[index];
  if (!tool) return;
  const waiting = (tool.names ?? [tool.name]).filter((item) => item !== name);
  tool.prefix = [...(tool.prefix ?? []), line];
  if (waiting.length > 0) {
    tool.names = waiting;
    tool.name = waiting[0] ?? '';
    return;
  }
  order.heldTools.splice(index, 1);
  for (const item of tool.prefix) stdout.write(`${item}\n`);
  stdout.write(`${tool.line}\n`);
}

function flushHeldActions(order: StreamOrder, stdout: NodeJS.WritableStream): void {
  const kept: HeldLine[] = [];
  for (const tool of order.heldTools) {
    if (tool.kind !== 'actions') {
      kept.push(tool);
      continue;
    }
    for (const item of tool.prefix ?? []) stdout.write(`${item}\n`);
    stdout.write(`${tool.line}\n`);
  }
  order.heldTools = kept;
}

function unsettledToolNames(event: SSEEvent): string[] {
  const actions = event.actions;
  if (!Array.isArray(actions)) return [];
  const names: string[] = [];
  for (const action of actions) {
    if (!action || typeof action !== 'object') continue;
    const row = action as ProgressAction;
    const settled = typeof row.durationMs === 'number' || typeof row.success === 'boolean' || row.error != null;
    if (settled) continue;
    names.push(typeof row.tool === 'string' && row.tool ? row.tool : 'tool');
  }
  return names;
}

function eventField(event: SSEEvent, key: string): string {
  const payload = event.payload;
  if (!payload || typeof payload !== 'object') return '';
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function writeStreamJsonEvent(order: StreamOrder, event: SSEEvent, stdout: NodeJS.WritableStream): void {
  const line = JSON.stringify(event);
  const actions = String(event.type) === 'executed_actions';
  if (actions || event.type === 'content' || event.type === 'done') flushHeldActions(order, stdout);
  if (actions) {
    const names = unsettledToolNames(event);
    const matched: string[] = [];
    for (const name of names) {
      const index = order.pendingAnswers.findIndex((answer) => answer.name === name);
      if (index < 0) continue;
      const answer = order.pendingAnswers.splice(index, 1)[0];
      if (answer) matched.push(answer.line);
    }
    if (matched.length > 0 || names.length === 0) {
      for (const answer of matched) stdout.write(`${answer}\n`);
      stdout.write(`${line}\n`);
      return;
    }
    order.heldTools.push({
      name: names[0] ?? '',
      id: '',
      line,
      kind: 'actions',
      names,
    });
    return;
  }
  if (event.type === 'tool_call') {
    const name = eventField(event, 'name');
    const index = order.pendingAnswers.findIndex((answer) => answer.name === name);
    if (index >= 0) {
      const answer = order.pendingAnswers.splice(index, 1)[0];
      stdout.write(`${answer.line}\n${line}\n`);
      return;
    }
    order.heldTools.push({ name, id: eventField(event, 'id'), line, kind: 'call' });
    return;
  }
  if (event.type === 'tool_result') {
    const name = eventField(event, 'name');
    const id = eventField(event, 'id');
    const index = order.heldTools.findIndex((tool) => (id && tool.id === id) || (name && tool.name === name));
    if (index >= 0) {
      const tool = order.heldTools.splice(index, 1)[0];
      stdout.write(`${tool.line}\n`);
    }
  }
  stdout.write(`${line}\n`);
}

function writeHeld(tool: HeldLine, stdout: NodeJS.WritableStream, extra?: string): void {
  for (const item of tool.prefix ?? []) stdout.write(`${item}\n`);
  if (extra) stdout.write(`${extra}\n`);
  stdout.write(`${tool.line}\n`);
}

function flushStreamOrder(order: StreamOrder, stdout: NodeJS.WritableStream): void {
  const pending = order.pendingAnswers.splice(0);
  const held = order.heldTools.splice(0);
  const used = new Set<number>();
  for (const answer of pending) {
    const index = held.findIndex((tool, toolIndex) => {
      if (used.has(toolIndex)) return false;
      return tool.name === answer.name || (tool.names?.includes(answer.name) ?? false);
    });
    if (index < 0) {
      stdout.write(`${answer.line}\n`);
      continue;
    }
    used.add(index);
    const tool = held[index];
    if (tool) writeHeld(tool, stdout, answer.line);
  }
  held.forEach((tool, index) => {
    if (!used.has(index)) writeHeld(tool, stdout);
  });
}

function watchApprovals(
  client: AgentClient,
  spec: ApprovalSpec,
  request: RunRequest,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
  autoAnswered: AutoAnswered[],
  streamOrder: StreamOrder,
  onDenied: () => void,
): { stop: () => void } {
  let stopped = false;
  const loop = (async () => {
    for await (const event of client.events()) {
      if (stopped) return;
      if (event.channel === 'approval:request') {
        const prompt = event.payload as {
          requestId?: string;
          toolName?: string;
          category?: string;
          mode?: string;
          checkpoint?: 'standard' | 'outward';
          arguments?: unknown;
        };
        if (!prompt.requestId) continue;
        const kind = decisionFor(spec, { mode: prompt.mode, checkpoint: prompt.checkpoint }, 'run');
        if (kind === 'prompt') continue;
        if (denied(kind)) onDenied();
        const record: AutoAnswered = {
          kind: 'approval',
          toolName: prompt.toolName ?? '',
          category: prompt.category ?? '',
          decision: kind,
        };
        autoAnswered.push(record);
        writeAnswerBeforeTool(streamOrder, record, stdout, request.streamJson);
        if (!request.json && !request.streamJson && record.toolName === 'network_egress' && kind === 'allow_once') {
          stderr.write(`${egressProgressLine(prompt.arguments)}\n`);
        }
        await client.decideApproval(
          prompt.requestId,
          kind,
          kind === 'allow_once' ? UNATTENDED_APPROVAL_REASON : undefined,
        );
      } else if (event.channel === 'ask-user:request') {
        const prompt = event.payload as {
          requestId?: string;
          prompt?: string;
          intro?: string;
          questions?: { id: string; text?: string }[];
        };
        if (!prompt.requestId) continue;
        if (spec.answerAsk) {
          const questions = prompt.questions?.length ? prompt.questions : [{ id: 'answer' }];
          const asked = questions.map((question) => question.text?.trim() ?? '').find((text) => text.length > 0) ?? '';
          const record: AutoAnswered = { kind: 'ask_user', prompt: (asked || prompt.prompt || prompt.intro || '').trim() };
          autoAnswered.push(record);
          writeAnswerBeforeTool(streamOrder, record, stdout, request.streamJson);
          await client.answerAsk(prompt.requestId, { answers: autoAnswer(questions), unattended: true });
        } else {
          await client.answerAsk(prompt.requestId, {});
        }
      }
    }
  })();
  void loop;
  return {
    stop() {
      stopped = true;
    },
  };
}

interface ProgressAction {
  id?: string;
  tool?: string;
  arguments?: unknown;
  view?: { title?: string };
  success?: boolean;
  error?: unknown;
  durationMs?: number;
  approval?: { kind?: string; cached?: boolean };
}

function formatRunDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 10_000) return `${(Math.round(ms / 100) / 10).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}

function progressArgs(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  for (const key of ['command', 'path', 'file', 'url', 'query']) {
    const field = record[key];
    if (typeof field === 'string' && field.length > 0) return field;
  }
  return '';
}

function egressTarget(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const record = value as { host?: unknown; port?: unknown };
  const host = typeof record.host === 'string' ? record.host : '';
  if (!host) return '';
  const port = typeof record.port === 'number' ? record.port : null;
  if (port === null || port === 80 || port === 443) return host;
  return `${host}:${port}`;
}

function egressProgressLine(args: unknown): string {
  const target = egressTarget(args);
  return `▸ network_egress  ${target}  ✓ ${cliText('tui.toolAuto')}`.trimEnd();
}

function toolProgressLine(action: ProgressAction): string {
  const name = typeof action.tool === 'string' && action.tool ? action.tool : 'tool';
  const title = typeof action.view?.title === 'string' ? action.view.title : '';
  const args = title && title !== name ? title : progressArgs(action.arguments);
  const failed = action.success === false || action.error != null;
  const duration = typeof action.durationMs === 'number' ? formatRunDuration(action.durationMs) : '';
  const mark = failed ? '✗' : '✓';
  const base = duration ? `${mark} ${duration}` : mark;
  const cached = action.approval?.kind === 'allow_for_session' && action.approval.cached === true;
  const status = cached ? `${base} 本会话已允许` : base;
  return `▸ ${name}  ${args}  ${status}`.trimEnd();
}

function writeToolProgress(event: SSEEvent, stderr: NodeJS.WritableStream, printed: Set<string>): void {
  const actions = event.actions;
  if (!Array.isArray(actions)) return;
  for (const action of actions) {
    if (!action || typeof action !== 'object') continue;
    const row = action as ProgressAction;
    const settled = typeof row.durationMs === 'number' || typeof row.success === 'boolean' || row.error != null;
    if (!settled) continue;
    const name = typeof row.tool === 'string' ? row.tool : 'tool';
    // The grant line is written when the approval is allowed. A later snapshot
    // of the same grant must not print a second row.
    if (name === 'network_egress') continue;
    const key = typeof row.id === 'string' && row.id ? row.id : `${name}:${toolProgressLine(row)}`;
    if (printed.has(key)) continue;
    printed.add(key);
    stderr.write(`${toolProgressLine(row)}\n`);
  }
}

/** Settings the failure text quotes: provider label, host, credential source. */
export interface RunContext {
  providerLabel: string;
  host: string;
  model?: string;
  credentialSource?: 'config' | 'env' | 'none';
  envName?: string;
  logPath: string;
  /** Tool steps finished before the failure; a resumed turn will not repeat them. */
  completedSteps: number;
}

function observeEvent(
  event: SSEEvent,
  request: RunRequest,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
  text: string[],
  streamOrder: StreamOrder,
  printedTools: Set<string>,
  settings: RunContext,
): number {
  if (request.streamJson) writeStreamJsonEvent(streamOrder, event, stdout);
  if (event.type === 'content' && typeof event.content === 'string') {
    text.push(event.content);
    if (!request.json && !request.streamJson) stdout.write(event.content);
  }
  if (!request.json && !request.streamJson) {
    if (String(event.type) === 'executed_actions') writeToolProgress(event, stderr, printedTools);
    if (event.type === 'tool_call') {
      const name = typeof event.payload?.name === 'string' ? event.payload.name : 'tool';
      stderr.write(`tool ${name}\n`);
    }
  }
  if (event.type === 'error') {
    const message = typeof event.message === 'string' ? event.message : 'error';
    const statusCode = typeof event.statusCode === 'number' ? event.statusCode : undefined;
    if (request.streamJson) {
      // The event already went to stdout verbatim; the classification is for
      // whoever reads stderr next to it.
      if (request.verbose) stderr.write(`${message}\n`);
    } else {
      const report = failureReport({
        message,
        kind: event.code === 'chat_busy' ? 'unknown' : undefined,
        ...(statusCode !== undefined ? { statusCode } : {}),
        providerLabel: settings.providerLabel,
        host: settings.host,
        ...(request.chatId ? { chatId: request.chatId } : {}),
        ...(settings.completedSteps > 0 ? { completedSteps: settings.completedSteps } : {}),
        ...(settings.model ? { model: settings.model } : {}),
        ...(settings.credentialSource ? { credentialSource: settings.credentialSource } : {}),
        ...(settings.envName ? { envName: settings.envName } : {}),
      });
      for (const line of failureLines(report)) stderr.write(`${line}\n`);
      if (request.verbose) {
        stderr.write(`\n日志：${settings.logPath}\n`);
        if (event.code) stderr.write(`错误码：${event.code}\n`);
      }
    }
    if (event.code === 'chat_busy') return EXIT_CHAT_BUSY;
    if (message.includes('storage upgrade blocked') || message.includes('newer than this program')) {
      return EXIT_STORAGE_UPGRADE;
    }
    return EXIT_TURN_FAILED;
  }
  if (event.type === 'budget_exhausted') {
    if (!request.streamJson) stderr.write('budget exhausted\n');
    return EXIT_BUDGET;
  }
  return EXIT_OK;
}

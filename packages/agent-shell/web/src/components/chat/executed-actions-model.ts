/**
 * ExecutedActionsCard 的纯函数半侧（W5-2）：web_search / web_fetch 的
 * 中文摘要。从 action.arguments / action.result 提取关键信息，让工具卡
 * 一眼可读（查了什么、抓了什么、几条结果、HTTP 状态），而不是甩原始 JSON。
 *
 * result 的形态：sidecar ToolResult `{ success, data?, error? }`；桌面
 * CoreLoop 路径上 data 可能被 context-compactor 截断过大字段，但
 * result_count / status / bytes / truncated 这些小字段原样保留。
 */

import {
  classifyShellCommand,
  extractFileChangePreview,
  extractSkillInvocation,
  isBenignSearchNoMatch,
  parseJsonValue,
  parseTerminalExecution,
  parseToolEnvelope,
  truncateOutputMiddle,
  type ClassifiedShellAction,
  type FileChangePreview,
  type TerminalExecutionView,
  type ToolEnvelope,
  type TruncatedOutput,
} from '@steerable/agent-protocol';
import { t } from '@/i18n';
import { agentLabel } from '@/i18n/agent-label';
import { findAgentForProfile } from './orchestration-children-model';

export {
  classifyShellCommand,
  extractFileChangePreview,
  extractSkillInvocation,
  isBenignSearchNoMatch,
  parseJsonValue,
  parseTerminalExecution,
  parseToolEnvelope,
  truncateOutputMiddle,
  type ClassifiedShellAction,
  type FileChangePreview,
  type TerminalExecutionView,
  type ToolEnvelope,
  type TruncatedOutput,
};

export const SLOW_TOOL_THRESHOLD_MS = 5_000;

interface WebToolResultData {
  result_count?: unknown;
  status?: unknown;
  bytes?: unknown;
  truncated?: unknown;
  url?: unknown;
}

function resultData(result: unknown): WebToolResultData | null {
  if (!result || typeof result !== 'object') return null;
  const data = (result as { data?: unknown }).data;
  return data && typeof data === 'object' ? (data as WebToolResultData) : null;
}

function shortUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const u = new URL(raw);
    const path = u.pathname === '/' ? '' : u.pathname;
    const text = `${u.host}${path}`;
    return text.length > 48 ? `${text.slice(0, 45)}…` : text;
  } catch {
    return raw.length > 48 ? `${raw.slice(0, 45)}…` : raw;
  }
}

function formatBytes(n: unknown): string | null {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

/**
 * web_search / web_fetch 的卡片摘要；非这两个工具返回 null（调用方回落到
 * 通用参数摘要）。
 */
export function summarizeWebAction(
  tool: string,
  args: unknown,
  result: unknown,
): string | null {
  const obj =
    args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const data = resultData(result);
  const failed =
    result &&
    typeof result === 'object' &&
    (result as { success?: unknown }).success === false;

  if (tool === 'web_search') {
    const query = typeof obj.query === 'string' ? obj.query : '';
    const head = t('Search "{query}"', {
      query: query.length > 40 ? `${query.slice(0, 37)}…` : query,
    });
    if (failed || !data) return head;
    const count = typeof data.result_count === 'number' ? data.result_count : null;
    return count === null ? head : t('{head} → {count} results', { head, count });
  }
  if (tool === 'web_fetch') {
    const head = t('Fetch {url}', { url: shortUrl(obj.url) ?? t('unknown address') });
    if (failed || !data) return head;
    const parts: string[] = [];
    if (typeof data.status === 'number') parts.push(String(data.status));
    const size = formatBytes(data.bytes);
    if (size) parts.push(size);
    if (data.truncated === true) parts.push(t('truncated'));
    return parts.length > 0 ? `${head} → ${parts.join(' · ')}` : head;
  }
  return null;
}

interface RunCodeCall {
  tool?: unknown;
  arguments?: unknown;
  result?: unknown;
}

/**
 * run_code 的卡片摘要：描述 + 内层工具次数，而不是整段程序 JSON。
 */
export function summarizeRunCodeAction(
  tool: string,
  args: unknown,
  result: unknown,
): string | null {
  if (tool !== 'run_code') return null;
  const obj =
    args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const description =
    typeof obj.description === 'string' && obj.description.trim()
      ? obj.description.trim()
      : t('Program');
  const head =
    description.length > 40 ? `${description.slice(0, 37)}…` : description;
  const parsed = asObject(parseJsonValue(result));
  const calls = runCodeCalls(result);
  const failed = parsed?.success === false;
  if (failed) return t('Program "{name}" failed', { name: head });
  return calls.length > 0
    ? t('Program "{name}" · {count} inner tools', { name: head, count: calls.length })
    : t('Program "{name}"', { name: head });
}

export interface ExecutedActionLike {
  id?: string;
  tool: string;
  arguments?: unknown;
  result?: unknown;
  sandbox?: { backend?: string; enforcement: string };
  approval?: { kind?: string; cached?: boolean; auto?: boolean };
  view?: {
    card?: ActionCardKind;
    kind?: string;
    title?: string;
    declared?: boolean;
  };
  durationMs?: number;
}

export type ActionCardKind = 'generic' | 'terminal' | 'diff' | 'search' | 'read' | 'web';

const KNOWN_TOOL_CARDS: Readonly<Record<string, ActionCardKind>> = {
  local_exec_shell: 'terminal',
  pwsh: 'terminal',
  bash: 'terminal',
  bash_session: 'terminal',
  write_stdin: 'terminal',
  local_run_snippet: 'terminal',
  local_run_script: 'terminal',
  local_read_file: 'read',
  read_file: 'read',
  view_image: 'read',
  capture_display: 'read',
  local_list_scripts: 'read',
  worktree_list: 'read',
  worktree_status: 'read',
  inspect_visual: 'read',
  transcribe_audio: 'read',
  lsp_diagnostics: 'read',
  lsp_definition: 'read',
  lsp_hover: 'read',
  lsp_document_symbols: 'read',
  memory_read: 'read',
  session_event_read: 'read',
  mcp_list_resources: 'read',
  mcp_read_resource: 'read',
  local_write_file: 'diff',
  write_file: 'diff',
  local_edit_file: 'diff',
  edit_file: 'diff',
  apply_patch: 'diff',
  grep: 'search',
  glob: 'search',
  lsp_references: 'search',
  tool_search: 'search',
  memory_search: 'search',
  session_search: 'search',
  web_search: 'web',
  web_fetch: 'web',
};

/** Resolve visual card family from host declaration or known built-in tool table (never prefix-guessed). */
export function resolveActionCard(action: {
  tool: string;
  view?: { card?: ActionCardKind; declared?: boolean };
}): ActionCardKind {
  if (action.view?.declared && action.view.card) return action.view.card;
  return KNOWN_TOOL_CARDS[action.tool] ?? 'generic';
}

export const MAX_WEB_SUMMARY_CHARS = 240;
const MAX_SUMMARY_TOOLTIP_CHARS = 500;

function normalizeSingleLine(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function clipSingleLine(raw: string, max = MAX_WEB_SUMMARY_CHARS): string {
  const clean = normalizeSingleLine(raw);
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function formatReadRangeSuffix(obj: Record<string, unknown>): string {
  const start = typeof obj.startLine === 'number' && Number.isFinite(obj.startLine) ? obj.startLine : null;
  const end = typeof obj.endLine === 'number' && Number.isFinite(obj.endLine) ? obj.endLine : null;
  if (start !== null && end !== null) return `:L${start}-${end}`;
  if (start !== null) return `:L${start}`;
  return '';
}

export function summarizeArgumentsWide(
  args: unknown,
  max = MAX_WEB_SUMMARY_CHARS,
): { summary: string | null; tooltip?: string } {
  if (args === null || args === undefined) return { summary: null };
  if (typeof args === 'string') {
    const summary = clipSingleLine(args, max);
    const tooltip = clipSingleLine(args, MAX_SUMMARY_TOOLTIP_CHARS);
    return summary ? { summary, tooltip } : { summary: null };
  }
  if (typeof args !== 'object') {
    const text = String(args);
    return { summary: clipSingleLine(text, max) || null };
  }
  const obj = args as Record<string, unknown>;
  for (const key of ['command', 'cmd', 'url', 'query', 'path', 'file', 'target', 'message']) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim().length > 0) {
      const raw =
        key === 'path' || key === 'file' || key === 'target'
          ? `${v.trim()}${formatReadRangeSuffix(obj)}`
          : v;
      return {
        summary: clipSingleLine(raw, max),
        tooltip: clipSingleLine(raw, MAX_SUMMARY_TOOLTIP_CHARS),
      };
    }
  }
  return { summary: null };
}

/**
 * Extract single-line summary and hover tooltip for web tool rows.
 * Keeps CLI's 60-char `view.title` untouched while letting wide web rows fill
 * available width before CSS `truncate` adds an ellipsis.
 */
export function extractWebActionSummary(action: {
  tool: string;
  arguments?: unknown;
  result?: unknown;
  view?: { card?: ActionCardKind; title?: string; declared?: boolean };
}): { summary: string | null; tooltip?: string } {
  const asked = askRowSummary(action);
  if (asked) return { summary: asked, tooltip: clipSingleLine(asked, MAX_SUMMARY_TOOLTIP_CHARS) };

  const egress = egressRowSummary(action);
  if (egress) return { summary: egress, tooltip: egress };

  if (action.tool === 'delegate_subagent') {
    const sub = summarizeDelegateSubagent(action.arguments);
    const { task } = parseDelegateSubagent(action.arguments);
    return {
      summary: sub,
      tooltip: task ? clipSingleLine(task, MAX_SUMMARY_TOOLTIP_CHARS) : undefined,
    };
  }
  if (isTaskFamilyTool(action.tool)) {
    const summary = summarizeTaskAction(action.tool, action.arguments, action.result);
    return { summary, tooltip: summary ?? undefined };
  }
  const runCode = summarizeRunCodeAction(action.tool, action.arguments, action.result);
  if (runCode) return { summary: runCode, tooltip: runCode };

  const web = summarizeWebAction(action.tool, action.arguments, action.result);
  if (web) return { summary: web, tooltip: web };

  const obj = asObject(action.arguments);
  if (action.view?.declared) {
    const card = action.view.card;
    if (card === 'terminal' && obj) {
      const raw =
        stringField(obj, 'command') ??
        stringField(obj, 'cmd') ??
        stringField(obj, 'code') ??
        stringField(obj, 'chars') ??
        stringField(obj, 'scriptId');
      if (raw) {
        return {
          summary: clipSingleLine(raw),
          tooltip: clipSingleLine(raw, MAX_SUMMARY_TOOLTIP_CHARS),
        };
      }
    }
    if ((card === 'read' || card === 'diff') && obj) {
      const rawPath =
        stringField(obj, 'path') ?? stringField(obj, 'file') ?? stringField(obj, 'target');
      if (rawPath) {
        const withRange = `${rawPath}${formatReadRangeSuffix(obj)}`;
        return {
          summary: clipSingleLine(withRange),
          tooltip: clipSingleLine(withRange, MAX_SUMMARY_TOOLTIP_CHARS),
        };
      }
    }
    if (card === 'search' && obj) {
      const rawPattern = stringField(obj, 'pattern') ?? stringField(obj, 'query');
      if (rawPattern) {
        return {
          summary: clipSingleLine(rawPattern),
          tooltip: clipSingleLine(rawPattern, MAX_SUMMARY_TOOLTIP_CHARS),
        };
      }
    }
    const declaredTitle = action.view.title?.trim() || null;
    return { summary: declaredTitle, tooltip: declaredTitle ?? undefined };
  }

  return summarizeArgumentsWide(action.arguments);
}

/**
 * Collapse consecutive identical `full` / `partial` sandbox pills within a
 * contiguous tool block so repeated shell commands do not spam the same tag.
 * Unsandboxed (`enforcement === 'none'` or unknown) is surfaced on every row.
 */
export function shouldShowSandboxBadge(
  actions: ReadonlyArray<{ sandbox?: { backend?: string; enforcement: string } }>,
  index: number,
): boolean {
  const current = actions[index]?.sandbox;
  if (!current) return false;
  if (current.enforcement !== 'full' && current.enforcement !== 'partial') {
    return true;
  }
  if (index <= 0) return true;
  const prev = actions[index - 1]?.sandbox;
  if (!prev) return true;
  return prev.enforcement !== current.enforcement || prev.backend !== current.backend;
}

/**
 * Inline sandbox pill policy inside the compact turn timeline:
 * routine `'full'` / `'partial'` sandbox posture moves into the expanded
 * terminal `cwd` subtitle; only unsandboxed (`enforcement === 'none'` or
 * unrecognized) calls highlight inline.
 */
export function shouldShowInlineSandboxPill(action: {
  sandbox?: { backend?: string; enforcement: string };
}): boolean {
  if (!action.sandbox) return false;
  return action.sandbox.enforcement !== 'full' && action.sandbox.enforcement !== 'partial';
}

export interface DelegateSubagentView {
  profile: string | null;
  task: string | null;
}

const BUILTIN_DELEGATE_LABELS: Record<string, string> = {
  explore: 'Explore',
  research: 'Research',
  coder: 'Coding',
  'general-purpose': 'General',
};

function builtinDelegateLabel(profile: string): string {
  const source = BUILTIN_DELEGATE_LABELS[profile];
  return source ? t(source) : profile;
}

const BUILTIN_DELEGATE_COLORS: Record<string, string> = {
  explore: '#0ea5e9',
  research: '#2563eb',
  coder: '#16a34a',
  'general-purpose': '#7c3aed',
};

export interface TurnParticipant {
  key: string;
  name: string;
  color: string;
}

type AgentRef = { id: string; slug: string | null; name: string; color?: string | null };

function participantFromProfile(
  profile: string,
  agents: ReadonlyArray<AgentRef>,
): TurnParticipant {
  const match = findAgentForProfile(profile, agents);
  return {
    key: match?.id ?? profile,
    name: match ? agentLabel(match) : builtinDelegateLabel(profile),
    color: match?.color || BUILTIN_DELEGATE_COLORS[profile] || '#7c3aed',
  };
}

/**
 * 本回合顶栏要画的智能体。用户 `@提及` 了谁就画谁（含父代理若未点名则
 * 仍放最前）；没有提及才回落到实际 `delegate_subagent` / 子代理生命周期，
 * 避免内置画像「探索」顶替用户点名的智能助手、日程规划。
 */
export function collectTurnParticipants(
  parent: { id: string; name: string; color?: string | null } | null,
  input: {
    agents?: ReadonlyArray<AgentRef>;
    children?: ReadonlyArray<{ profile?: string }>;
    actions?: ReadonlyArray<{ tool: string; arguments?: unknown }>;
    mentionedAgentIds?: string[];
  },
): TurnParticipant[] {
  const agents = input.agents ?? [];
  const out: TurnParticipant[] = [];
  const seen = new Set<string>();
  const push = (item: TurnParticipant) => {
    if (seen.has(item.key)) return;
    seen.add(item.key);
    out.push(item);
  };
  const pushAgent = (agent: AgentRef) => {
    push({
      key: agent.id,
      name: agentLabel(agent),
      color: agent.color || '#7c3aed',
    });
  };
  const mentioned = (input.mentionedAgentIds ?? []).filter((id) => id.length > 0);
  if (mentioned.length > 0) {
    if (parent && !mentioned.includes(parent.id)) {
      push({
        key: parent.id,
        name: agentLabel(parent),
        color: parent.color || '#7c3aed',
      });
    }
    for (const id of mentioned) {
      const agent = agents.find((item) => item.id === id);
      if (agent) pushAgent(agent);
    }
    return out;
  }
  if (parent) {
    push({
      key: parent.id,
      name: agentLabel(parent),
      color: parent.color || '#7c3aed',
    });
  }
  for (const child of input.children ?? []) {
    if (child.profile) push(participantFromProfile(child.profile, agents));
  }
  for (const action of input.actions ?? []) {
    if (action.tool !== 'delegate_subagent') continue;
    const { profile } = parseDelegateSubagent(action.arguments);
    if (profile) push(participantFromProfile(profile, agents));
  }
  return out;
}

const MENTION_TOKEN = /(?<=^|\s)@([^\s@]+)/g;

function mentionedIdsFromMetadata(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const meta = JSON.parse(raw) as { mentionedAgentIds?: unknown };
    if (!Array.isArray(meta.mentionedAgentIds)) return [];
    return meta.mentionedAgentIds.filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
  } catch {
    return [];
  }
}

/** 上一轮用户消息里点名的智能体：优先 metadata，否则按正文 `@名` 扫描。 */
export function extractMentionedAgentIds(
  user: { content?: string; messageMetadata?: string | null } | null | undefined,
  agents: ReadonlyArray<AgentRef>,
): string[] {
  if (!user) return [];
  const fromMeta = mentionedIdsFromMetadata(user.messageMetadata);
  if (fromMeta.length > 0) {
    const known = new Set(agents.map((agent) => agent.id));
    return fromMeta.filter((id) => known.has(id));
  }
  const content = user.content ?? '';
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const match of content.matchAll(MENTION_TOKEN)) {
    const name = match[1];
    const agent = agents.find((item) => item.name === name || item.slug === name);
    if (!agent || seen.has(agent.id)) continue;
    seen.add(agent.id);
    ids.push(agent.id);
  }
  return ids;
}

/**
 * `delegate_subagent` 的参数投影：画像名 + 自包含任务正文。
 */
export function parseDelegateSubagent(args: unknown): DelegateSubagentView {
  if (!args || typeof args !== 'object') return { profile: null, task: null };
  const obj = args as Record<string, unknown>;
  const profile =
    typeof obj.subagent_type === 'string' && obj.subagent_type.trim()
      ? obj.subagent_type.trim()
      : null;
  const task =
    typeof obj.task === 'string' && obj.task.trim() ? obj.task.trim() : null;
  return { profile, task };
}

/**
 * 把 `subagent_type` 映射成卡片上的显示名：先匹配会话智能体，再退回内置画像中文名，再退回画像原文。
 */
export function delegateSubagentDisplayName(
  profile: string | null,
  agents: ReadonlyArray<{ id: string; slug: string | null; name: string }>,
): string {
  if (!profile) return t('Subagent');
  const match = findAgentForProfile(profile, agents);
  if (match) return agentLabel(match);
  return builtinDelegateLabel(profile);
}

/** 任务正文作行摘要；没有任务时返回 null，调用方不再回落 JSON。 */
export function summarizeDelegateSubagent(args: unknown): string | null {
  const { task } = parseDelegateSubagent(args);
  if (!task) return null;
  return clip(task);
}

function clip(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max - 3)}…` : text;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(obj: Record<string, unknown> | null, key: string): string | null {
  if (!obj) return null;
  const value = obj[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

const DELEGATE_STATUS_LABELS: Record<string, string> = {
  budget_exhausted: 'budget exhausted',
  failed: 'failure',
  cancelled: 'cancellation',
};

/** 把 sidecar 的英文失败句收成行头/错误栏可读的中文。 */
export function humanizeDelegateError(error: string | null): string | null {
  if (!error) return null;
  if (error.includes('orchestration_budget_exceeded')) return t('Orchestration budget used up');
  const ended = error.match(/sub-agent ended with status:\s*(\S+)/i);
  if (ended) {
    const status = ended[1].replace(/[.,;]+$/, '');
    const label = DELEGATE_STATUS_LABELS[status];
    return t('Subagent ended due to {reason}', { reason: label ? t(label) : status });
  }
  if (error.includes('budget_exhausted')) {
    return t('Subagent ended due to {reason}', { reason: t('budget exhausted') });
  }
  return error;
}

export interface TaskSnapshotView {
  taskId: string | null;
  status: string | null;
  task: string | null;
  answer: string | null;
  error: string | null;
  worktreeLabel: string | null;
  hint: string | null;
}

function worktreeLabel(obj: Record<string, unknown>): string | null {
  const path = stringField(obj, 'worktreePath');
  if (path) return path;
  const wt = asObject(obj.worktree);
  if (!wt) return null;
  const wtPath = stringField(wt, 'path');
  const branch = stringField(wt, 'branch');
  if (wtPath && branch) return `${wtPath} · ${branch}`;
  return wtPath ?? branch;
}

function snapshotFromRecord(obj: Record<string, unknown>): TaskSnapshotView {
  return {
    taskId: stringField(obj, 'taskId'),
    status: stringField(obj, 'status'),
    task: stringField(obj, 'task'),
    answer: stringField(obj, 'answer') ?? stringField(obj, 'answerPreview'),
    error: stringField(obj, 'error'),
    worktreeLabel: worktreeLabel(obj),
    hint: stringField(obj, 'hint'),
  };
}

function snapshotUseful(view: TaskSnapshotView): boolean {
  return Boolean(
    view.taskId || view.status || view.task || view.answer || view.worktreeLabel || view.hint,
  );
}

/** `task_*` 工具结果：兼容扁平返回和 CoreLoop `{success, data:{task}}`。 */
export function parseTaskToolOutput(result: unknown): {
  items: TaskSnapshotView[];
  hint: string | null;
  error: string | null;
} {
  const env = parseToolEnvelope(result);
  const nested = asObject(env.fields.task);
  const items: TaskSnapshotView[] = [];
  if (Array.isArray(env.fields.tasks)) {
    for (const row of env.fields.tasks) {
      const obj = asObject(row);
      if (!obj) continue;
      const view = snapshotFromRecord(obj);
      if (snapshotUseful(view)) items.push(view);
    }
  } else if (nested) {
    const view = snapshotFromRecord(nested);
    if (snapshotUseful(view)) items.push(view);
  } else {
    const view = snapshotFromRecord(env.fields);
    if (snapshotUseful(view)) items.push(view);
  }
  return {
    items,
    hint: stringField(env.fields, 'hint'),
    error: env.error,
  };
}

/** 右侧过程栏的打开目标。终态卡用 `task` 当标题。 */
export interface InspectTaskInput {
  id: string;
  chatId: string;
  title?: string;
  task?: string;
  /** 子代理过程：按它自己的 durable record 读，而不是任务表。 */
  recordId?: string;
  /** 目标仍在运行——面板据此轮询并显示「正在推理」。 */
  live?: boolean;
}

export function inspectTaskTitle(input: InspectTaskInput): string {
  return input.title ?? input.task ?? t('Background task');
}

/** 工具行能打开右侧「后台推理」时抽出 taskId 和标题。 */
export function inspectableTaskFromAction(
  tool: string,
  args: unknown,
  result?: unknown,
): { id: string; title: string } | null {
  if (!isTaskFamilyTool(tool)) return null;
  const parsed = parseTaskToolOutput(result);
  const argId = stringField(asObject(args), 'taskId');
  const id = parsed.items[0]?.taskId ?? argId;
  if (!id) return null;
  const title =
    parseTaskRun(args).task
    ?? parsed.items[0]?.task
    ?? parsed.items[0]?.hint
    ?? t('Background task');
  return { id, title };
}

export interface TaskRunView {
  task: string | null;
  worktree: boolean;
  worktreeName: string | null;
  dependsOn: string[];
}

/** `task_run` 的参数投影。 */
export function parseTaskRun(args: unknown): TaskRunView {
  const obj = asObject(args);
  const dependsOn = Array.isArray(obj?.dependsOn)
    ? obj.dependsOn.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  return {
    task: stringField(obj, 'task'),
    worktree: obj?.worktree === true,
    worktreeName: stringField(obj, 'worktreeName'),
    dependsOn,
  };
}

export function shortTaskId(id: string): string {
  return id.slice(0, 8);
}

export const TASK_FAMILY_TOOLS = [
  'task_run',
  'task_send',
  'task_status',
  'task_result',
] as const;

export type TaskFamilyTool = (typeof TASK_FAMILY_TOOLS)[number];

export function isTaskFamilyTool(tool: string): tool is TaskFamilyTool {
  return (TASK_FAMILY_TOOLS as readonly string[]).includes(tool);
}

/** 行头标题：不露出 `task_run` 这类工具原名。 */
export function taskToolLabel(tool: string, args: unknown): string | null {
  switch (tool) {
    case 'task_run':
      return parseTaskRun(args).worktree ? t('Background task · Isolated') : t('Background task');
    case 'task_send':
      return t('Relay to task');
    case 'task_status':
      return t('Check tasks');
    case 'task_result':
      return t('Collect result');
    default:
      return null;
  }
}

function taskRunStatus(result: unknown): string | null {
  const env = parseToolEnvelope(result);
  const direct = stringField(env.fields, 'status');
  if (direct) return direct;
  const nested = asObject(env.fields.task);
  return nested ? stringField(nested, 'status') : null;
}

/** `task_*` 家族的行摘要。 */
export function summarizeTaskAction(
  tool: string,
  args: unknown,
  result?: unknown,
): string | null {
  if (tool === 'task_run') {
    const parsed = parseTaskRun(args);
    if (!parsed.task) return null;
    const head = clip(parsed.task);
    if (taskRunStatus(result) === 'blocked') return t('{head} · Waiting on dependencies', { head });
    if (parsed.worktree) return t('{head} · Isolated workspace', { head });
    return head;
  }
  if (tool === 'task_send') {
    const message = stringField(asObject(args), 'message');
    return message ? clip(message) : null;
  }
  if (tool === 'task_status') {
    const id = stringField(asObject(args), 'taskId');
    if (id) return shortTaskId(id);
    const total = asObject(result)?.total;
    return typeof total === 'number' ? t('{count} tasks', { count: total }) : t('This chat');
  }
  if (tool === 'task_result') {
    const id = stringField(asObject(args), 'taskId');
    return id ? shortTaskId(id) : null;
  }
  return null;
}

function runCodeBody(result: unknown): Record<string, unknown> | null {
  const obj = asObject(parseJsonValue(result));
  if (!obj) return null;
  return asObject(obj.data) ?? obj;
}

function runCodeCalls(result: unknown): RunCodeCall[] {
  const calls = runCodeBody(result)?.calls;
  return Array.isArray(calls) ? (calls as RunCodeCall[]) : [];
}

function approvalFromNestedResult(result: unknown): ExecutedActionLike['approval'] {
  const marker = asObject(runCodeBody(result)?._approval);
  if (!marker || typeof marker.kind !== 'string') return undefined;
  return {
    kind: marker.kind,
    ...(marker.cached === true ? { cached: true } : {}),
    ...(marker.auto === true ? { auto: true } : {}),
  };
}

/** Flatten a run_code action into the outer program plus inner tool rows. */
export function expandRunCodeActions<T extends ExecutedActionLike>(actions: T[]): T[] {
  const out: T[] = [];
  for (const action of actions) {
    out.push(action);
    if (action.tool !== 'run_code') continue;
    const calls = runCodeCalls(action.result);
    for (const call of calls) {
      const name = typeof call.tool === 'string' ? call.tool : 'tool';
      out.push({
        ...action,
        id: undefined,
        view: undefined,
        durationMs: undefined,
        tool: name,
        arguments: call.arguments,
        result: call.result,
        approval: approvalFromNestedResult(call.result),
      });
    }
  }
  return out;
}

export interface AskReplay {
  unattended: boolean;
  lines: string[];
}

/** First question, used as the folded tool-row title. The intro is only a fallback. */
export function askRowSummary(action: { tool?: string; arguments?: unknown; result?: unknown }): string {
  if (action.tool !== 'ask_user') return '';
  return firstQuestionText(action.result) || firstQuestionText(action.arguments);
}

/** Host on a settled egress row. Ports 80 and 443 are omitted. */
export function egressRowSummary(action: { tool?: string; arguments?: unknown }): string {
  if (action.tool !== 'network_egress') return '';
  const value = action.arguments;
  if (!value || typeof value !== 'object') return '';
  const record = value as { host?: unknown; port?: unknown };
  const host = typeof record.host === 'string' ? record.host : '';
  if (!host) return '';
  const port = typeof record.port === 'number' ? record.port : null;
  if (port === null || port === 80 || port === 443) return host;
  return `${host}:${port}`;
}

/** Questions and answers from an ask_user result, including a JSON preview. */
export function askReplay(result: unknown): AskReplay | null {
  const record = unwrapAsk(result);
  if (!record) return null;
  const asked: string[] = [];
  const rendered: string[] = [];
  for (const question of record.questions) {
    if (!question || typeof question !== 'object') continue;
    const row = question as { id?: unknown; text?: unknown };
    const text = typeof row.text === 'string' ? row.text.trim() : '';
    if (!text) continue;
    asked.push(text);
    const id = typeof row.id === 'string' ? row.id : '';
    rendered.push(id ? answerText(record.answers[id]) : '');
  }
  if (asked.length === 0) return null;
  const filled = rendered.filter((value) => value.length > 0);
  const first = filled[0];
  const shared = first !== undefined && filled.length === asked.length && filled.every((value) => value === first);
  const lines = shared
    ? [...asked.map((text) => t('Question {text}', { text })), t('Answer {text}', { text: first })]
    : asked.flatMap((text, index) => {
        const answer = rendered[index] ?? '';
        return answer
          ? [t('Question {text}', { text }), t('Answer {text}', { text: answer })]
          : [t('Question {text}', { text })];
      });
  return { unattended: record.unattended === true, lines };
}

function unwrapAsk(result: unknown): { questions: unknown[]; answers: Record<string, unknown>; unattended?: boolean } | null {
  if (typeof result === 'string') {
    const trimmed = result.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return unwrapAsk(parsed);
    } catch {
      return null;
    }
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const record = result as {
    questions?: unknown;
    answers?: unknown;
    data?: unknown;
    value?: unknown;
    unattended?: unknown;
  };
  if (Array.isArray(record.questions) && record.answers && typeof record.answers === 'object' && !Array.isArray(record.answers)) {
    return {
      questions: record.questions,
      answers: record.answers as Record<string, unknown>,
      ...(record.unattended === true ? { unattended: true } : {}),
    };
  }
  if (record.value && typeof record.value === 'object') {
    const inner = unwrapAsk(record.value);
    if (inner) return record.unattended === true ? { ...inner, unattended: true } : inner;
  }
  if (record.data && typeof record.data === 'object') {
    const inner = unwrapAsk(record.data);
    if (inner) return record.unattended === true ? { ...inner, unattended: true } : inner;
  }
  return null;
}

function firstQuestionText(value: unknown): string {
  const unwrapped = unwrapAsk(value);
  const questions = unwrapped?.questions ?? questionList(value);
  for (const question of questions) {
    if (!question || typeof question !== 'object') continue;
    const text = (question as { text?: unknown }).text;
    if (typeof text === 'string' && text.trim()) return text.trim();
  }
  return '';
}

function questionList(value: unknown): unknown[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const questions = (value as { questions?: unknown }).questions;
  return Array.isArray(questions) ? questions : [];
}

function answerText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim())
    .join(', ');
}

// ─────────────────────────────────────────────────────────────────────────────
// R1 / R2 / R3 / R6: Turn Header Dedup, Rich Tool Previews & Tool Group Folding
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Omit per-turn agent badge header in ordinary single-agent chats when the
 * sole participant is already the active `currentAgent` and the user did not
 * explicitly `@mention` an agent.
 */
export function shouldShowTurnAgentBadges(input: {
  participants: ReadonlyArray<{ key: string }>;
  currentAgent: { id: string } | null;
  mentionedAgentIds: readonly string[];
}): boolean {
  const { participants, currentAgent, mentionedAgentIds } = input;
  if (participants.length === 0) return false;
  if (participants.length > 1) return true;
  if (mentionedAgentIds.length > 0) return true;
  if (!currentAgent) return true;
  return participants[0]?.key !== currentAgent.id;
}

export interface ActionStatusInfo {
  status: 'running' | 'succeeded' | 'failed';
  benignNoMatch: boolean;
  classifiedShell: ClassifiedShellAction | null;
  terminal: TerminalExecutionView | null;
}

export function isShellActionTool(tool: string): boolean {
  return tool === 'local_exec_shell' || tool === 'bash' || tool === 'pwsh' || tool === 'bash_session';
}

export function isActionRunning(action: {
  tool: string;
  arguments?: unknown;
  result?: unknown;
}): boolean {
  return action.result === undefined || action.result === null;
}

/**
 * Interactive tool call waiting on human input (`ask_user`); must remain
 * directly visible even if parallel sibling tools exist in the same round.
 */
export function isInteractiveRunningAction(action: {
  tool: string;
  arguments?: unknown;
  result?: unknown;
}): boolean {
  return action.tool === 'ask_user' && isActionRunning(action);
}

export function deriveActionStatusInfo(action: {
  tool: string;
  arguments?: unknown;
  result?: unknown;
}): ActionStatusInfo {
  const isShell = isShellActionTool(action.tool);
  const args = asObject(action.arguments);
  const rawCmd = isShell ? (stringField(args, 'command') ?? stringField(args, 'cmd')) : null;
  const classifiedShell = rawCmd ? classifyShellCommand(rawCmd) : null;

  if (action.result === undefined || action.result === null) {
    return {
      status: 'running',
      benignNoMatch: false,
      classifiedShell,
      terminal: null,
    };
  }

  const terminal =
    isShell || action.tool === 'local_run_snippet' || action.tool === 'local_run_script'
      ? parseTerminalExecution(action)
      : null;

  if (terminal && isBenignSearchNoMatch(classifiedShell, terminal)) {
    return {
      status: 'succeeded',
      benignNoMatch: true,
      classifiedShell,
      terminal,
    };
  }

  if (terminal && terminal.exitCode !== null && terminal.exitCode !== 0) {
    return {
      status: 'failed',
      benignNoMatch: false,
      classifiedShell,
      terminal,
    };
  }

  const env = parseToolEnvelope(action.result);
  if (env.success === false || env.error) {
    return {
      status: 'failed',
      benignNoMatch: false,
      classifiedShell,
      terminal,
    };
  }
  if (env.success === true) {
    return {
      status: 'succeeded',
      benignNoMatch: false,
      classifiedShell,
      terminal,
    };
  }
  if (typeof action.result === 'object' && action.result !== null && 'error' in action.result) {
    return {
      status: 'failed',
      benignNoMatch: false,
      classifiedShell,
      terminal,
    };
  }
  return {
    status: 'succeeded',
    benignNoMatch: false,
    classifiedShell,
    terminal,
  };
}

export interface ImageCropRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ImageActionPreview {
  isCapture: boolean;
  settled: boolean;
  path: string | null;
  displayName: string;
  inlineDataUrl: string | null;
  width: number | null;
  height: number | null;
  region: ImageCropRegion | null;
}

function fileBaseName(rawPath: string): string {
  const clean = rawPath.replace(/[\\/]+$/, '');
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function parseCropRegion(raw: unknown): ImageCropRegion | null {
  const obj = asObject(raw);
  if (!obj) return null;
  const x = typeof obj.x === 'number' && Number.isFinite(obj.x) ? obj.x : null;
  const y = typeof obj.y === 'number' && Number.isFinite(obj.y) ? obj.y : null;
  const w =
    typeof obj.w === 'number' && Number.isFinite(obj.w)
      ? obj.w
      : typeof obj.width === 'number' && Number.isFinite(obj.width)
        ? obj.width
        : null;
  const h =
    typeof obj.h === 'number' && Number.isFinite(obj.h)
      ? obj.h
      : typeof obj.height === 'number' && Number.isFinite(obj.height)
        ? obj.height
        : null;
  if (x === null || y === null || w === null || h === null || w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

function extractInlineImageDataUrl(result: unknown, fields: Record<string, unknown>): string | null {
  const directUrl = stringField(fields, 'dataUrl') ?? stringField(fields, 'imageUrl');
  if (directUrl && directUrl.startsWith('data:image/')) return directUrl;
  const mime = stringField(fields, 'mimeType') ?? stringField(fields, 'mime');
  const b64 = stringField(fields, 'base64') ?? stringField(fields, 'imageBase64');
  if (mime && mime.startsWith('image/') && b64) {
    return `data:${mime};base64,${b64}`;
  }
  const contentArr = Array.isArray(fields.content)
    ? fields.content
    : Array.isArray(asObject(parseJsonValue(result))?.content)
      ? (asObject(parseJsonValue(result))?.content as unknown[])
      : null;
  if (contentArr) {
    for (const part of contentArr) {
      const p = asObject(part);
      if (!p) continue;
      if (p.type === 'image' && typeof p.data === 'string') {
        const partMime = stringField(p, 'mimeType') ?? 'image/png';
        return `data:${partMime};base64,${p.data}`;
      }
    }
  }
  return null;
}

export function parseImageAction(action: {
  tool: string;
  arguments?: unknown;
  result?: unknown;
}): ImageActionPreview | null {
  const args = asObject(action.arguments);
  const env = parseToolEnvelope(action.result);
  const inlineDataUrl = extractInlineImageDataUrl(action.result, env.fields);
  const isImageTool =
    action.tool === 'view_image' ||
    action.tool === 'capture_display' ||
    action.tool === 'generate_image';
  if (!isImageTool && !inlineDataUrl) return null;

  const isCapture =
    action.tool === 'capture_display' ||
    action.tool === 'generate_image' ||
    (!isImageTool && Boolean(inlineDataUrl));
  const settled = action.result !== undefined && action.result !== null;
  const argPath = stringField(args, 'path') ?? stringField(args, 'file');
  const firstGeneratedPath =
    Array.isArray(env.fields.images) &&
    env.fields.images[0] &&
    typeof env.fields.images[0] === 'object' &&
    typeof (env.fields.images[0] as Record<string, unknown>).path === 'string'
      ? String((env.fields.images[0] as Record<string, unknown>).path)
      : null;
  const resolvedSourcePath =
    stringField(env.fields, 'sourcePath') ??
    stringField(env.fields, 'path') ??
    stringField(env.fields, 'filePath') ??
    firstGeneratedPath;
  const rawPath = resolvedSourcePath ?? argPath;
  const displaySource = argPath ?? resolvedSourcePath;
  const displayName = displaySource
    ? fileBaseName(displaySource)
    : isCapture
      ? t('Screen')
      : t('Image');
  const width =
    typeof env.fields.originalWidth === 'number'
      ? env.fields.originalWidth
      : typeof env.fields.width === 'number'
        ? env.fields.width
        : null;
  const height =
    typeof env.fields.originalHeight === 'number'
      ? env.fields.originalHeight
      : typeof env.fields.height === 'number'
        ? env.fields.height
        : null;
  const region = parseCropRegion(args?.region ?? args?.crop);

  return {
    isCapture,
    settled,
    path: rawPath,
    displayName,
    inlineDataUrl,
    width,
    height,
    region,
  };
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  host: string;
  snippet: string | null;
}

export interface WebSearchActionView {
  query: string;
  resultCount: number | null;
  results: WebSearchResultItem[];
}

function hostFromUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl;
  }
}

export function parseWebSearchAction(action: {
  tool: string;
  arguments?: unknown;
  result?: unknown;
}): WebSearchActionView | null {
  if (action.tool !== 'web_search') return null;
  const args = asObject(action.arguments);
  const query = stringField(args, 'query') ?? stringField(args, 'q') ?? '';
  const env = parseToolEnvelope(action.result);
  const rawList = Array.isArray(env.fields.results)
    ? env.fields.results
    : Array.isArray(env.fields.items)
      ? env.fields.items
      : Array.isArray(env.fields.sources)
        ? env.fields.sources
        : [];
  const results: WebSearchResultItem[] = [];
  for (const row of rawList) {
    const obj = asObject(row);
    if (!obj) continue;
    const url = stringField(obj, 'url') ?? stringField(obj, 'link');
    if (!url) continue;
    const title = stringField(obj, 'title') ?? shortUrl(url) ?? url;
    const snippet =
      stringField(obj, 'snippet') ??
      stringField(obj, 'description') ??
      stringField(obj, 'summary');
    results.push({
      title,
      url,
      host: hostFromUrl(url),
      snippet,
    });
  }
  const explicitCount =
    typeof env.fields.result_count === 'number'
      ? env.fields.result_count
      : typeof env.fields.resultCount === 'number'
        ? env.fields.resultCount
        : results.length > 0
          ? results.length
          : null;
  return {
    query,
    resultCount: explicitCount,
    results,
  };
}

export interface WebFetchActionView {
  url: string | null;
  host: string | null;
  displayTarget: string;
  title: string | null;
  status: number | null;
  sizeLabel: string | null;
  excerpt: string | null;
}

export function parseWebFetchAction(action: {
  tool: string;
  arguments?: unknown;
  result?: unknown;
}): WebFetchActionView | null {
  if (action.tool !== 'web_fetch') return null;
  const args = asObject(action.arguments);
  const env = parseToolEnvelope(action.result);
  const url = stringField(args, 'url') ?? stringField(env.fields, 'url');
  const host = url ? hostFromUrl(url) : null;
  const title = stringField(env.fields, 'title');
  const displayTarget = title
    ? host
      ? `${clipSingleLine(title, 90)} (${host})`
      : clipSingleLine(title, 100)
    : shortUrl(url) ?? t('unknown address');
  const status = typeof env.fields.status === 'number' ? env.fields.status : null;
  const sizeLabel = formatBytes(env.fields.bytes);
  const excerpt =
    stringField(env.fields, 'content') ??
    stringField(env.fields, 'markdown') ??
    stringField(env.fields, 'text') ??
    (typeof action.result === 'string' && !action.result.trimStart().startsWith('{')
      ? action.result
      : env.message);

  return {
    url,
    host,
    displayTarget,
    title,
    status,
    sizeLabel,
    excerpt,
  };
}

export interface TodoItemView {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
}

export interface TodoWriteActionView {
  items: TodoItemView[];
  completedCount: number;
  totalCount: number;
  activeContent: string | null;
}

export function parseTodoWriteAction(action: {
  tool: string;
  arguments?: unknown;
  result?: unknown;
}): TodoWriteActionView | null {
  if (action.tool !== 'todo_write' && action.tool !== 'update_plan') return null;
  const args = asObject(action.arguments);
  const env = parseToolEnvelope(action.result);
  const rawTodos = Array.isArray(args?.todos)
    ? args.todos
    : Array.isArray(args?.plan)
      ? args.plan
      : Array.isArray(env.fields.todos)
        ? env.fields.todos
        : null;
  if (!rawTodos) return null;
  const items: TodoItemView[] = [];
  rawTodos.forEach((raw, idx) => {
    const row = asObject(raw);
    if (!row) return;
    const content = stringField(row, 'content') ?? stringField(row, 'step') ?? stringField(row, 'title');
    if (!content) return;
    const rawStatus = stringField(row, 'status') ?? 'pending';
    const status: TodoItemView['status'] =
      rawStatus === 'completed' || rawStatus === 'done'
        ? 'completed'
        : rawStatus === 'in_progress' || rawStatus === 'active'
          ? 'in_progress'
          : rawStatus === 'cancelled'
            ? 'cancelled'
            : 'pending';
    items.push({
      id: stringField(row, 'id') ?? `todo-${idx}`,
      content,
      status,
    });
  });
  if (items.length === 0) return null;
  const completedCount = items.filter((item) => item.status === 'completed').length;
  const activeContent = items.find((item) => item.status === 'in_progress')?.content ?? null;
  return {
    items,
    completedCount,
    totalCount: items.length,
    activeContent,
  };
}

/** Concise `Question → Answer` summary for human-answered `ask_user` rows, masking secret answers. */
export function askInlineSummary(action: {
  tool?: string;
  arguments?: unknown;
  result?: unknown;
}): string {
  if (action.tool !== 'ask_user') return '';
  const unwrapped = unwrapAsk(action.result);
  if (!unwrapped || unwrapped.unattended === true) return askRowSummary(action);
  for (const q of unwrapped.questions) {
    const row = asObject(q);
    if (!row) continue;
    const text = stringField(row, 'text');
    if (!text) continue;
    const id = stringField(row, 'id');
    const isSecret = row.secret === true || row.isSecret === true || (id ? /secret|password|token|key/i.test(id) : false);
    const rawAnswer = id ? answerText(unwrapped.answers[id]) : '';
    if (!rawAnswer) return clipSingleLine(text, 120);
    const shownAnswer = isSecret ? '••••••' : clipSingleLine(rawAnswer, 80);
    return `${clipSingleLine(text, 80)} → ${shownAnswer}`;
  }
  return askRowSummary(action);
}

export interface MemoryActionView {
  kind: 'search' | 'read' | 'save';
  summary: string;
  scope: string | null;
  detail: string | null;
}

export function parseMemoryAction(action: {
  tool: string;
  arguments?: unknown;
  result?: unknown;
}): MemoryActionView | null {
  if (!action.tool.startsWith('memory_')) return null;
  const args = asObject(action.arguments);
  const env = parseToolEnvelope(action.result);
  const scope = stringField(args, 'scope') ?? stringField(env.fields, 'scope');

  if (action.tool === 'memory_search') {
    const query = stringField(args, 'query') ?? stringField(args, 'q') ?? t('All memories');
    return {
      kind: 'search',
      summary: clipSingleLine(query, 120),
      scope,
      detail: env.message,
    };
  }
  if (action.tool === 'memory_read' || action.tool === 'memory_get' || action.tool === 'memory_list') {
    const target =
      stringField(args, 'key') ??
      stringField(args, 'topic') ??
      stringField(args, 'path') ??
      stringField(args, 'id') ??
      scope ??
      t('Workspace memory');
    return {
      kind: 'read',
      summary: clipSingleLine(target, 120),
      scope,
      detail: stringField(env.fields, 'content') ?? env.message,
    };
  }
  const content =
    stringField(args, 'content') ??
    stringField(args, 'old_text') ??
    stringField(args, 'fact') ??
    stringField(args, 'memory') ??
    stringField(args, 'summary') ??
    stringField(args, 'key') ??
    env.message ??
    '';
  return {
    kind: 'save',
    summary: clipSingleLine(content, 120),
    scope,
    detail: content || null,
  };
}

function extractPresentFilePaths(args: unknown): string[] {
  const obj = asObject(args);
  if (!obj) return [];
  const rawList = Array.isArray(obj.files)
    ? obj.files
    : Array.isArray(obj.paths)
      ? obj.paths
      : typeof obj.path === 'string'
        ? [obj.path]
        : [];
  const out: string[] = [];
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
    } else {
      const row = asObject(item);
      const p = stringField(row, 'path') ?? stringField(row, 'file');
      if (p) out.push(p);
    }
  }
  return out;
}

/**
 * Filter out settled, succeeded `present_files` actions once the turn has
 * finished and `TurnFilesCard` already presents those deliverables below the answer.
 */
export function filterRedundantPresentFiles<T extends ExecutedActionLike>(
  actions: readonly T[],
  deliveredFilePaths?: ReadonlySet<string> | null,
): T[] {
  if (!deliveredFilePaths || deliveredFilePaths.size === 0) return [...actions];
  const deliveredBaseNames = new Set(Array.from(deliveredFilePaths, (p) => fileBaseName(p)));
  return actions.filter((action) => {
    if (action.tool !== 'present_files') return true;
    const statusInfo = deriveActionStatusInfo(action);
    if (statusInfo.status !== 'succeeded') return true;
    const requested = extractPresentFilePaths(action.arguments);
    if (requested.length === 0) return false;
    return !requested.every(
      (p) => deliveredFilePaths.has(p) || deliveredBaseNames.has(fileBaseName(p)),
    );
  });
}

export type DisplayActionRow<T extends ExecutedActionLike = ExecutedActionLike> =
  | { kind: 'single'; action: T; originalIndex: number }
  | { kind: 'merged-read'; actions: T[]; files: string[]; firstIndex: number };

export type TimelineToolSegment<T extends ExecutedActionLike = ExecutedActionLike> =
  | { kind: 'item'; row: DisplayActionRow<T> }
  | {
      kind: 'fold-group';
      summary: string;
      isSearchOnly: boolean;
      rows: DisplayActionRow<T>[];
      rawCount: number;
    };

function plainReadFilesOf(action: ExecutedActionLike): string[] | null {
  const statusInfo = deriveActionStatusInfo(action);
  if (statusInfo.status !== 'succeeded') return null;
  if (shouldShowInlineSandboxPill(action) || Boolean(action.approval)) return null;
  if (extractSkillInvocation(action) !== null) return null;
  if (parseImageAction(action) !== null) return null;

  if (action.tool === 'local_read_file' || action.tool === 'read_file') {
    const args = asObject(action.arguments);
    const rawPath = stringField(args, 'path') ?? stringField(args, 'file') ?? stringField(args, 'target');
    if (!rawPath) return null;
    return [`${rawPath}${formatReadRangeSuffix(args ?? {})}`];
  }
  if (statusInfo.classifiedShell?.kind === 'read') {
    return statusInfo.classifiedShell.files;
  }
  return null;
}

/** Merge consecutive succeeded plain-file reads into a single `Read a, b, c` row. */
export function mergeConsecutiveReadRows<T extends ExecutedActionLike>(
  actions: readonly T[],
): DisplayActionRow<T>[] {
  const rows: DisplayActionRow<T>[] = [];
  let i = 0;
  while (i < actions.length) {
    const current = actions[i]!;
    const firstFiles = plainReadFilesOf(current);
    if (!firstFiles) {
      rows.push({ kind: 'single', action: current, originalIndex: i });
      i += 1;
      continue;
    }
    const batchActions: T[] = [current];
    const batchFiles: string[] = [...firstFiles];
    let j = i + 1;
    while (j < actions.length) {
      const next = actions[j]!;
      const nextFiles = plainReadFilesOf(next);
      if (!nextFiles) break;
      batchActions.push(next);
      for (const f of nextFiles) {
        if (!batchFiles.includes(f)) batchFiles.push(f);
      }
      j += 1;
    }
    if (batchActions.length >= 2) {
      rows.push({
        kind: 'merged-read',
        actions: batchActions,
        files: batchFiles,
        firstIndex: i,
      });
    } else {
      rows.push({ kind: 'single', action: current, originalIndex: i });
    }
    i = j;
  }
  return rows;
}

export type FoldableRoundActionKind = 'explore' | 'search' | 'run' | 'image';

/**
 * True when an action is a settled, terminal housekeeping step (`present_files`,
 * or `todo_write` / `update_plan` with all items completed/cancelled) that
 * models frequently emit alongside the final conclusion in the closing round.
 */
export function isTerminalHousekeepingAction(action: ExecutedActionLike): boolean {
  if (deriveActionStatusInfo(action).status !== 'succeeded') return false;
  if (action.tool === 'present_files') return true;
  if (action.tool === 'todo_write' || action.tool === 'update_plan') {
    const todo = parseTodoWriteAction(action);
    return (
      todo !== null &&
      todo.items.every((item) => item.status === 'completed' || item.status === 'cancelled')
    );
  }
  return false;
}

function isDeniedApproval(approval: ExecutedActionLike['approval']): boolean {
  if (!approval?.kind) return false;
  return approval.kind === 'deny' || approval.kind === 'declined' || approval.kind === 'reject';
}

/**
 * Classify a settled tool action for cross-round timeline folding.
 * Returns `null` for high-value, failed, running, unsandboxed, or declined actions
 * so they remain directly visible at top level.
 */
export function classifyFoldableRoundAction(
  action: ExecutedActionLike,
): FoldableRoundActionKind | null {
  const statusInfo = deriveActionStatusInfo(action);
  if (statusInfo.status !== 'succeeded') return null;
  if (shouldShowInlineSandboxPill(action) || isDeniedApproval(action.approval)) return null;
  if (action.tool === 'run_code') return null;
  if (action.tool === 'delegate_subagent' || isTaskFamilyTool(action.tool)) return null;
  if (action.tool === 'ask_user') return null;
  if (extractSkillInvocation(action) !== null) return null;
  if (extractFileChangePreview(action) !== null) return null;
  if (parseTodoWriteAction(action) !== null) return null;
  if (parseMemoryAction(action) !== null) return null;
  if (action.tool === 'web_search' || action.tool === 'web_fetch') return null;
  if (parseImageAction(action) !== null) {
    return action.tool === 'view_image' ? 'image' : null;
  }

  if (statusInfo.classifiedShell) {
    if (statusInfo.classifiedShell.kind === 'search') return 'search';
    if (statusInfo.classifiedShell.kind === 'list' || statusInfo.classifiedShell.kind === 'read') {
      return 'explore';
    }
    return 'run';
  }
  const card = resolveActionCard(action);
  if (card === 'search') return 'search';
  if (card === 'read') return 'explore';
  return 'run';
}

export function summarizeFoldedRoundKinds(
  kinds: readonly FoldableRoundActionKind[],
): { summary: string; isSearchOnly: boolean } {
  if (kinds.length > 0 && kinds.every((kind) => kind === 'image')) {
    return {
      summary: t('Viewed {count} images', { count: kinds.length }),
      isSearchOnly: false,
    };
  }
  let exploreCount = 0;
  let searchCount = 0;
  let runCount = 0;
  for (const kind of kinds) {
    if (kind === 'search') {
      exploreCount += 1;
      searchCount += 1;
    } else if (kind === 'explore') {
      exploreCount += 1;
    } else if (kind === 'run') {
      runCount += 1;
    }
  }
  const isSearchOnly = exploreCount > 0 && searchCount === exploreCount && runCount === 0;
  if (exploreCount > 0 && runCount === 0) {
    return { summary: t('Explored files'), isSearchOnly };
  }
  if (runCount > 0 && exploreCount === 0) {
    return {
      summary:
        runCount === 1
          ? t('Ran 1 command')
          : t('Ran {count} commands', { count: runCount }),
      isSearchOnly: false,
    };
  }
  return {
    summary:
      runCount === 1
        ? t('Explored files · ran 1 command')
        : t('Explored files · ran {count} commands', { count: runCount }),
    isSearchOnly: false,
  };
}

function classifyRoutineBucket(action: ExecutedActionLike): 'explore' | 'run' | 'high-value' {
  const foldable = classifyFoldableRoundAction(action);
  if (foldable === 'explore' || foldable === 'search') return 'explore';
  if (foldable === 'run') return 'run';
  return 'high-value';
}

export function summarizeRoutineToolRows<T extends ExecutedActionLike>(
  rows: readonly DisplayActionRow<T>[],
): { summary: string; isSearchOnly: boolean; rawCount: number } {
  let exploreCount = 0;
  let searchCount = 0;
  let runCount = 0;
  let rawCount = 0;

  const inspectOne = (action: T) => {
    rawCount += 1;
    const statusInfo = deriveActionStatusInfo(action);
    if (statusInfo.classifiedShell) {
      if (statusInfo.classifiedShell.kind === 'search') {
        exploreCount += 1;
        searchCount += 1;
        return;
      }
      if (statusInfo.classifiedShell.kind === 'list' || statusInfo.classifiedShell.kind === 'read') {
        exploreCount += 1;
        return;
      }
      runCount += 1;
      return;
    }
    const card = resolveActionCard(action);
    if (card === 'search') {
      exploreCount += 1;
      searchCount += 1;
    } else if (card === 'read') {
      exploreCount += 1;
    } else {
      runCount += 1;
    }
  };

  for (const row of rows) {
    if (row.kind === 'merged-read') {
      for (const act of row.actions) inspectOne(act);
    } else {
      inspectOne(row.action);
    }
  }

  const isSearchOnly = exploreCount > 0 && searchCount === exploreCount && runCount === 0;
  if (exploreCount > 0 && runCount === 0) {
    return { summary: t('Explored files'), isSearchOnly, rawCount };
  }
  if (runCount > 0 && exploreCount === 0) {
    return {
      summary:
        runCount === 1
          ? t('Ran 1 command')
          : t('Ran {count} commands', { count: runCount }),
      isSearchOnly: false,
      rawCount,
    };
  }
  return {
    summary:
      runCount === 1
        ? t('Explored files · ran 1 command')
        : t('Explored files · ran {count} commands', { count: runCount }),
    isSearchOnly: false,
    rawCount,
  };
}

/**
 * Segment a timeline `tools` block into second-level collapsible `fold-group`s
 * (for ≥ 2 contiguous routine explore/run calls) while keeping high-value
 * artifacts (`view_image`, `skill`, `diff`, `todo_write`, `web_*`, `delegate_subagent`,
 * unsandboxed, running, or failed rows) directly visible at L1.
 */
export function segmentTimelineToolRows<T extends ExecutedActionLike>(
  actions: readonly T[],
): TimelineToolSegment<T>[] {
  const merged = mergeConsecutiveReadRows(actions);
  const segments: TimelineToolSegment<T>[] = [];
  let routineBuffer: DisplayActionRow<T>[] = [];
  let routineRawCount = 0;

  const flushRoutine = () => {
    if (routineBuffer.length === 0) return;
    if (routineRawCount >= 2) {
      const { summary, isSearchOnly, rawCount } = summarizeRoutineToolRows(routineBuffer);
      segments.push({
        kind: 'fold-group',
        summary,
        isSearchOnly,
        rows: routineBuffer,
        rawCount,
      });
    } else {
      for (const row of routineBuffer) {
        segments.push({ kind: 'item', row });
      }
    }
    routineBuffer = [];
    routineRawCount = 0;
  };

  for (const row of merged) {
    if (row.kind === 'merged-read') {
      routineBuffer.push(row);
      routineRawCount += row.actions.length;
      continue;
    }
    const bucket = classifyRoutineBucket(row.action);
    if (bucket === 'high-value') {
      flushRoutine();
      segments.push({ kind: 'item', row });
    } else {
      routineBuffer.push(row);
      routineRawCount += 1;
    }
  }
  flushRoutine();
  return segments;
}

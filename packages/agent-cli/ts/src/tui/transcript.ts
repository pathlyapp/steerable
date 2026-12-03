import {
  classifyShellCommand,
  extractFileChangePreview,
  extractSkillInvocation,
  isBenignSearchNoMatch,
  parseJsonValue,
  parseTerminalExecution,
} from '@steerable/agent-protocol';
import { applyChildEvent, childLines, type ChildEvent } from './children.js';
import { cliText } from '../copy.js';

export interface ToolAction {
  id?: string;
  tool?: string;
  arguments?: unknown;
  view?: { title?: string };
  result?: unknown;
  success?: boolean;
  error?: unknown;
  durationMs?: number;
  approval?: { kind?: string; cached?: boolean; auto?: boolean };
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 10_000) return `${(Math.round(ms / 100) / 10).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}

const SHELL_TOOL_NAMES = new Set([
  'local_exec_shell',
  'bash',
  'pwsh',
  'shell',
  'local_run_snippet',
  'local_run_script',
]);

function extractShellCommandString(action: ToolAction): string {
  const args = parseJsonValue(action.arguments);
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const cmd = (args as { command?: unknown; cmd?: unknown }).command ?? (args as { cmd?: unknown }).cmd;
    if (typeof cmd === 'string' && cmd.trim()) return cmd.trim();
  }
  if (typeof action.view?.title === 'string' && action.view.title.trim()) {
    return action.view.title.trim();
  }
  return '';
}

function isBenignSearch(action: ToolAction): boolean {
  if (!SHELL_TOOL_NAMES.has(action.tool ?? '')) return false;
  const cmd = extractShellCommandString(action);
  if (!cmd) return false;
  return isBenignSearchNoMatch(classifyShellCommand(cmd), parseTerminalExecution(action));
}

export function toolStatus(action: ToolAction): string {
  const settled = typeof action.durationMs === 'number' || typeof action.success === 'boolean' || action.error != null;
  if (!settled) return '…';
  const benignNoMatch = isBenignSearch(action);
  const failed = !benignNoMatch && (action.success === false || action.error != null);
  if (!failed && askUserReplay(action)?.auto) return `✓ ${cliText('tui.toolAutoAnswer')}`;
  const mark = failed ? '✗' : '✓';
  const duration = typeof action.durationMs === 'number' ? formatDuration(action.durationMs) : '';
  const exitCode = failed && SHELL_TOOL_NAMES.has(action.tool ?? '')
    ? parseTerminalExecution(action).exitCode
    : null;
  const exitTag = exitCode !== null && exitCode !== 0 ? `(exit ${exitCode})` : '';
  const noMatchTag = benignNoMatch ? '无匹配' : '';
  const base = [mark, duration, exitTag, noMatchTag].filter((part) => part.length > 0).join(' ');
  if (action.approval?.kind === 'allow_for_session' && action.approval.cached === true) {
    return `${base} ${cliText('tui.toolSessionAllow')}`;
  }
  if (!failed && action.approval?.auto === true) return `${base} ${cliText('tui.toolAuto')}`;
  return base;
}

export function toolOutput(action: ToolAction): string {
  const error = textOf(action.error);
  if (error) return clip(error);
  if (action.tool === 'ui_surface_render') {
    const surfaceText = renderUiSurfacePlainText(action.result ?? action.arguments);
    if (surfaceText) return surfaceText;
  }
  // A reopened chat only has the stored result object, which has no string field the generic extractor reads.
  const replay = askUserReplay(action);
  if (replay) return clip(replay.lines);
  if (SHELL_TOOL_NAMES.has(action.tool ?? '')) {
    const parsed = parseTerminalExecution(action);
    const streams = [parsed.stdout, parsed.stderr, parsed.error]
      .filter((chunk): chunk is string => typeof chunk === 'string' && chunk.trim().length > 0);
    if (streams.length > 0) return clip(streams.join('\n'));
  }
  return clip(textOf(action.result));
}

export interface FormattedTuiToolHeader {
  label?: string;
  args?: string;
  meta?: string;
  diff?: string;
}

function shortBaseName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * Shared Tier-1 semantic tool header + diff recovery for interactive TUI rows.
 * Preserves canonical `name` on `TranscriptLine` while supplying friendly localized verbs.
 */
export function formatTuiToolHeader(action: ToolAction): FormattedTuiToolHeader {
  const tool = typeof action.tool === 'string' ? action.tool : '';
  const rawInput = { tool, arguments: action.arguments, result: action.result };

  const skill = extractSkillInvocation(rawInput);
  if (skill) {
    return { label: '✦ 启用技能', args: skill.skillName };
  }

  if (tool === 'view_image') {
    const args = parseJsonValue(action.arguments);
    const p = args && typeof args === 'object' && !Array.isArray(args)
      ? String((args as Record<string, unknown>).path ?? (args as Record<string, unknown>).file_path ?? '')
      : '';
    return { label: '查看图片', args: shortBaseName(p) || p };
  }

  if (tool === 'capture_display') {
    const res = parseJsonValue(action.result);
    const p = res && typeof res === 'object' && !Array.isArray(res)
      ? String((res as Record<string, unknown>).path ?? '')
      : '';
    return { label: '截取屏幕', args: p ? shortBaseName(p) : '' };
  }

  const fileChange = extractFileChangePreview(rawInput);
  if (fileChange) {
    const hasStats = fileChange.addedLines > 0 || fileChange.removedLines > 0;
    const meta = hasStats
      ? `+${fileChange.addedLines} -${fileChange.removedLines}`
      : fileChange.isWrite && fileChange.totalLines !== null
        ? `${fileChange.totalLines} 行`
        : undefined;
    return {
      label: fileChange.isWrite ? '新建文件' : '编辑',
      args: fileChange.path,
      meta,
      diff: fileChange.diff ?? undefined,
    };
  }

  if (tool === 'local_read_file' || tool === 'read_file') {
    const args = parseJsonValue(action.arguments);
    const p = args && typeof args === 'object' && !Array.isArray(args)
      ? String((args as Record<string, unknown>).path ?? (args as Record<string, unknown>).file_path ?? '')
      : '';
    return { label: '读取', args: p };
  }

  if (tool === 'grep' || tool === 'glob') {
    const args = parseJsonValue(action.arguments);
    const q = args && typeof args === 'object' && !Array.isArray(args)
      ? String((args as Record<string, unknown>).pattern ?? (args as Record<string, unknown>).query ?? '')
      : '';
    return { label: '搜索', args: q };
  }

  if (tool === 'web_search') {
    const args = parseJsonValue(action.arguments);
    const q = args && typeof args === 'object' && !Array.isArray(args)
      ? String((args as Record<string, unknown>).query ?? (args as Record<string, unknown>).q ?? '')
      : '';
    return { label: '搜索网页', args: q };
  }

  if (tool === 'web_fetch') {
    const args = parseJsonValue(action.arguments);
    const u = args && typeof args === 'object' && !Array.isArray(args)
      ? String((args as Record<string, unknown>).url ?? '')
      : '';
    return { label: '阅读网页', args: u };
  }

  if (tool === 'todo_write') {
    const args = parseJsonValue(action.arguments);
    const todos = args && typeof args === 'object' && !Array.isArray(args) && Array.isArray((args as { todos?: unknown }).todos)
      ? ((args as { todos: Array<{ status?: unknown }> }).todos)
      : [];
    const done = todos.filter((item) => item?.status === 'completed').length;
    return { label: '更新待办', args: todos.length > 0 ? `${done}/${todos.length} 已完成` : '' };
  }

  if (SHELL_TOOL_NAMES.has(tool) && !tool.startsWith('local_run_')) {
    const cmd = extractShellCommandString(action);
    if (cmd) {
      const classified = classifyShellCommand(cmd);
      if (classified.kind === 'list') {
        return { label: '列出目录', args: classified.paths.join(', ') };
      }
      if (classified.kind === 'read') {
        return { label: '读取', args: classified.files.join(', ') };
      }
      if (classified.kind === 'search') {
        const target = classified.query
          ? classified.path ? `${classified.query} (${classified.path})` : classified.query
          : (classified.path ?? '.');
        return { label: '搜索', args: target };
      }
      if (classified.kind === 'skill') {
        return { label: '✦ 启用技能', args: classified.skillName };
      }
      return { label: '运行', args: classified.command };
    }
  }

  return {};
}

/**
 * Plain-text ASCII table + numbered action hint degradation for `UiSurface` in TUI (R4 / wireframe C1).
 */
export function renderUiSurfacePlainText(raw: unknown): string {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return '';
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (!obj) return '';
  const surface =
    obj.surface && typeof obj.surface === 'object'
      ? (obj.surface as Record<string, unknown>)
      : obj.data && typeof obj.data === 'object' && (obj.data as Record<string, unknown>).surfaceId
        ? (obj.data as Record<string, unknown>)
        : obj;
  const title = typeof surface.title === 'string' ? surface.title : '';
  const components = Array.isArray(surface.components)
    ? (surface.components as Array<Record<string, unknown>>)
    : [];
  if (!title && components.length === 0) return '';

  const lines: string[] = [];
  const rev = typeof surface.revision === 'number' ? ` (v${surface.revision})` : '';
  if (title) lines.push(`[Workbench] ${title}${rev}`);

  const resolvedData =
    surface.resolvedData && typeof surface.resolvedData === 'object'
      ? (surface.resolvedData as Record<string, unknown>)
      : {};

  for (const comp of components) {
    if (comp.kind === 'steps' && Array.isArray(comp.steps)) {
      const stepText = (comp.steps as Array<Record<string, unknown>>)
        .map((s) => `${String(s.label ?? '')}[${String(s.status ?? 'pending')}]`)
        .join(' -> ');
      if (stepText) lines.push(`Steps: ${stepText}`);
    } else if (comp.kind === 'table') {
      const cols = Array.isArray(comp.columns)
        ? (comp.columns as Array<{ key?: string; label?: string }>)
        : [];
      const dataKey = typeof comp.dataKey === 'string' ? comp.dataKey : '';
      const rows =
        dataKey && Array.isArray(resolvedData[dataKey])
          ? (resolvedData[dataKey] as Array<Record<string, unknown>>)
          : Array.isArray(comp.rows)
            ? (comp.rows as Array<Record<string, unknown>>)
            : [];
      if (cols.length > 0) {
        lines.push(cols.map((c) => String(c.label ?? c.key ?? '')).join(' | '));
        lines.push(cols.map(() => '---').join('-+-'));
        for (const row of rows.slice(0, 20)) {
          lines.push(
            cols
              .map((c) => String(row[String(c.key ?? '')] ?? ''))
              .join(' | '),
          );
        }
        if (rows.length > 20) {
          lines.push(`... (${rows.length - 20} more rows)`);
        }
      }
    }
  }

  const actions = Array.isArray(surface.actions)
    ? (surface.actions as Array<{ id?: string; label?: string }>)
    : [];
  if (actions.length > 0) {
    lines.push(
      'Actions: ' +
        actions
          .map((a, idx) => `[${idx + 1}] ${String(a.label ?? a.id ?? '')} (${String(a.id ?? '')})`)
          .join('  '),
    );
  }
  return lines.join('\n');
}

/** First question, for the folded tool row. The intro stays out of that column. */
export function askRowSummary(action: ToolAction): string {
  if (action.tool !== 'ask_user') return '';
  return firstQuestionText(action.result) || firstQuestionText(action.arguments);
}

function askUserReplay(action: ToolAction): { lines: string; auto: boolean } | null {
  if (action.tool !== 'ask_user') return null;
  const record = unwrapAsk(action.result);
  if (!record) return null;
  const answers = record.answers;
  const asked: string[] = [];
  const rendered: string[] = [];
  for (const question of record.questions) {
    if (!question || typeof question !== 'object') continue;
    const row = question as { id?: unknown; text?: unknown };
    const text = typeof row.text === 'string' ? row.text.trim() : '';
    if (!text) continue;
    asked.push(text);
    const id = typeof row.id === 'string' ? row.id : '';
    rendered.push(id ? answerText(answers[id]) : '');
  }
  if (asked.length === 0) return null;
  const phrase = cliText('ask.unattended');
  const filled = rendered.filter((value) => value.length > 0);
  const first = filled[0];
  const shared = first !== undefined && filled.length === asked.length && filled.every((value) => value === first);
  const auto = record.unattended === true || (shared && first === phrase);
  const lines = shared
    ? [...asked.map((text) => `问 ${text}`), `答 ${first}`].join('\n')
    : asked.map((text, index) => {
        const answer = rendered[index] ?? '';
        return answer ? `问 ${text}\n答 ${answer}` : `问 ${text}`;
      }).join('\n');
  return { lines, auto };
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
  const record = result as { questions?: unknown; answers?: unknown; data?: unknown; value?: unknown; unattended?: unknown };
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
    .join('、');
}

export function plainMarkdown(source: string): string {
  const out: string[] = [];
  let fence = false;
  for (const line of source.replace(/\r\n/g, '\n').split('\n')) {
    if (line.trim().startsWith('```')) {
      fence = !fence;
      continue;
    }
    if (fence) {
      out.push(line);
      continue;
    }
    out.push(line
      .replace(/^#{1,6}\s+/, '')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/~~([^~\n]+)~~/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, '$1'));
  }
  return out.join('\n');
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  for (const key of ['stdout', 'output', 'content', 'text', 'message', 'error']) {
    if (typeof record[key] === 'string' && record[key]) return record[key];
  }
  const data = record.data;
  if (typeof data === 'string') return data;
  if (data && typeof data === 'object') return textOf(data);
  return '';
}

function clip(text: string): string {
  const trimmed = text.replace(/\s+$/g, '');
  return trimmed.length > 4000 ? `${trimmed.slice(0, 4000)}…` : trimmed;
}

export interface StoredMessage {
  role?: string;
  content?: string;
  createdAt?: string | number;
  messageMetadata?: string | null;
}

export type HistoryRow =
  | { kind: 'user' | 'assistant' | 'tree' | 'reasoning'; text: string }
  | { kind: 'tool'; action: ToolAction };

/** The list endpoint is newest-first. Dated lists are ordered by time; undated lists stay as given. */
export function historyRows(messages: readonly StoredMessage[]): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const message of inTimeOrder(messages)) {
    const meta = parseMeta(message.messageMetadata);
    if (message.role === 'user') {
      if (meta.internal === true) {
        const trigger = meta.trigger === 'loop' ? 'Loop 触发' : '目标续跑';
        rows.push({ kind: 'tree', text: trigger });
        continue;
      }
      rows.push({ kind: 'user', text: message.content ?? '' });
      continue;
    }
    const timeline = Array.isArray(meta.timeline) ? meta.timeline : null;
    if (timeline) {
      let sawText = false;
      for (const block of timeline) {
        if (!block || typeof block !== 'object') continue;
        const record = block as Record<string, unknown>;
        if (record.type === 'text' && typeof record.content === 'string' && record.content.length > 0) {
          sawText = true;
          rows.push({ kind: 'assistant', text: record.content });
        } else if (record.type === 'reasoning' && typeof record.content === 'string' && record.content.length > 0) {
          rows.push({ kind: 'reasoning', text: record.content });
        } else if (record.type === 'tools' && Array.isArray(record.actions)) {
          for (const action of record.actions) {
            if (action && typeof action === 'object') rows.push({ kind: 'tool', action: action as ToolAction });
          }
        }
      }
      if (!sawText && message.content) rows.push({ kind: 'assistant', text: message.content });
    } else {
      if (message.content) rows.push({ kind: 'assistant', text: message.content });
      const actions = Array.isArray(meta.executedActions) ? meta.executedActions : [];
      for (const action of actions) {
        if (action && typeof action === 'object') rows.push({ kind: 'tool', action: action as ToolAction });
      }
    }
    appendChildren(rows, meta.orchestrationChildEvents);
  }
  return rows;
}

function inTimeOrder(messages: readonly StoredMessage[]): StoredMessage[] {
  if (messages.length < 2) return [...messages];
  const times = messages.map((message) => message.createdAt == null ? null : String(message.createdAt));
  if (times.some((time) => time == null)) return [...messages];
  const first = times[0] ?? '';
  const last = times[times.length - 1] ?? '';
  if (first > last) return [...messages].reverse();
  return [...messages];
}

function appendChildren(rows: HistoryRow[], events: unknown): void {
  if (!Array.isArray(events)) return;
  let children: Parameters<typeof applyChildEvent>[0] = [];
  for (const event of events) {
    if (event && typeof event === 'object') children = applyChildEvent(children, event as ChildEvent);
  }
  for (const line of childLines(children)) rows.push({ kind: 'tree', text: line });
}

function parseMeta(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch (error) {
    void error;
  }
  return {};
}

import {
  extractLatestProposedPlan,
  splitMessageWithProposedPlans,
  truncateOutputMiddle,
} from '@steerable/agent-protocol';
import { Box, CURSOR_MARKER, Text, type Component } from '@earendil-works/pi-tui';

import { cliText } from '../copy.js';
import { childLines, type ChildRow } from './children.js';
import { splitAtCursor } from './editor.js';
import { keyLabel } from './keys.js';
import { plainMarkdown } from './transcript.js';

export interface TranscriptLine {
  kind: 'user' | 'assistant' | 'tool' | 'tree' | 'reasoning';
  text?: string;
  name?: string;
  /** Friendly localized verb for display while keeping `name` as the canonical tool identifier. */
  label?: string;
  args?: string;
  /** Compact trailing summary such as `+18 -5` or `42 行`. */
  meta?: string;
  status?: string;
  /** This row was answered by the unattended policy, so the status keeps the auto mark. */
  auto?: boolean;
  id?: string;
  output?: string;
  diff?: string;
  open?: boolean;
  streaming?: boolean;
}

export interface ChatRow {
  id: string;
  title: string;
  busy: boolean;
  selected: boolean;
  projectId?: string | null;
}

export interface PickRow {
  label: string;
  selected: boolean;
}

export interface TuiScreen {
  product: string;
  title: string;
  modelName: string;
  lines: TranscriptLine[];
  approval: { toolName: string; summary: string } | null;
  ask: { prompt: string } | null;
  chats: ChatRow[] | null;
  readOnly: boolean;
  help: boolean;
  draft: string;
  cursor: number;
  status: string;
  projectLabel?: string;
  ruleLabel?: string;
  picks?: PickRow[] | null;
  attachments?: string[];
  children?: ChildRow[];
  queued?: string[];
  search?: string | null;
  searchFocus?: number | null;
  scroll?: 'top' | 'bottom' | null;
  panel?: string[] | null;
  mode?: 'agent' | 'plan';
  permission?: 'ask' | 'auto' | 'read';
  approvalPolicy?: 'ask' | 'deny' | 'allow-read' | 'allow-all';
  todos?: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>;
  /** One-line configuration notice, such as a missing API key. */
  notice?: string | null;
  goal?: {
    objective: string;
    phase: 'active' | 'paused' | 'blocked' | 'complete';
    turns: number;
    blockedReason?: string;
  } | null;
  loops?: Array<{ id: string; prompt: string; intervalSeconds: number }>;
}

export function draftHint(): string {
  return `输入消息，${keyLabel('tui.input.submit')} 发送，${keyLabel('tui.input.newLine')} 换行`;
}

const caret = '▍';

export function renderScreen(screen: TuiScreen, width: number): string[] {
  const box = new Box(0, 0);
  for (const line of screenLines(screen)) box.addChild(new PlainLine(line));
  return box.render(width);
}

export function toolText(line: TranscriptLine): string {
  const headName = line.label ?? line.name ?? 'tool';
  const prefix = headName.startsWith('✦ ')
    ? headName
    : `▸ ${headName}`;
  return [prefix, line.args, line.meta, line.status]
    .filter((part): part is string => Boolean(part && part.length > 0))
    .join('  ')
    .trimEnd();
}

export function toolBlock(line: TranscriptLine): string[] {
  const head = toolText(line);
  if (!line.open) return [head];
  const rows: string[] = [];
  if (line.diff) {
    const diffSliced = truncateOutputMiddle(line.diff, { headLines: 8, tailLines: 6, minTotalLines: 16 });
    rows.push(...diffSliced.head.split('\n').map((row) => `  │ ${row}`));
    if (diffSliced.truncated) {
      rows.push(`    … 已省略中间 ${diffSliced.omittedLines} 行 …`);
      rows.push(...diffSliced.tail.split('\n').map((row) => `  │ ${row}`));
    }
  }
  if (line.output) {
    const outSliced = truncateOutputMiddle(line.output, { headLines: 4, tailLines: 4, minTotalLines: 10 });
    const headRows = outSliced.head.split('\n');
    if (!outSliced.truncated) {
      rows.push(...headRows.map((row, idx, arr) => `  ${idx === arr.length - 1 ? '└' : '│'} ${row}`));
    } else {
      const tailRows = outSliced.tail.split('\n');
      rows.push(...headRows.map((row) => `  │ ${row}`));
      rows.push(`    … 已省略中间 ${outSliced.omittedLines} 行 …`);
      rows.push(...tailRows.map((row, idx, arr) => `  ${idx === arr.length - 1 ? '└' : '│'} ${row}`));
    }
  }
  return rows.length > 0 ? [head, ...rows] : [head];
}

export function reasoningBlock(line: TranscriptLine): string[] {
  const head = line.streaming ? '思考 …' : '思考';
  if (!line.open || !line.text) return [head];
  return [head, ...line.text.split('\n').slice(0, 8).map((row) => `  ${row}`)];
}

export function chatText(chat: ChatRow): string {
  const mark = chat.selected ? '*' : ' ';
  const busy = chat.busy ? '  只读' : '';
  return `${mark} ${chat.id}  ${chat.title}${busy}`;
}

export function helpLines(): string[] {
  return [
    '/new 新会话',
    '/model 查看或切换模型',
    '/attach 附加文件',
    '@ 补全文件',
    '/clear 清屏',
    '/help 帮助',
    `${keyLabel('agent.tool.toggle')} 展开工具或思考`,
    `${keyLabel('agent.clipboard.paste')} 粘贴图片`,
    `${keyLabel('tui.altScreen.search')} 搜索记录`,
    `${keyLabel('tui.altScreen.top')} 记录顶  ${keyLabel('tui.altScreen.bottom')} 记录底`,
    `${keyLabel('agent.queue.pull')} 取回排队`,
    `${keyLabel('agent.copy.reply')} 复制回答`,
    `${keyLabel('agent.editor')} 外部编辑器`,
    '/status 用量',
    '/skills 技能',
    '/mcp MCP',
    '/export 导出会话',
    '/compact 压缩上下文',
    '/plan 计划模式',
    '/goal <目标> 持续执行',
    '/loop <间隔> <任务> 循环执行',
    '/tasks 后台任务',
    '/fork 分叉',
    '/rewind 回退',
    '/rules 项目规则',
    '/permissions 会话权限',
    '/copy 复制回答',
    '/editor 外部编辑器',
  ];
}

export function pickText(pick: PickRow): string {
  return `${pick.selected ? '*' : ' '} ${pick.label}`;
}

export function attachmentText(names: readonly string[]): string {
  return names.length > 0 ? `附件 ${names.join('  ')}` : '';
}

export function approvalLines(approval: { toolName: string; summary: string }): string[] {
  return [
    `审批 ${approval.toolName} ${approval.summary}`.trimEnd(),
    `${keyLabel('agent.approval.allowOnce')} 本次允许  ${keyLabel('agent.approval.allowSession')} 本会话  ${keyLabel('agent.approval.allowAlways')} 总是`,
    `${keyLabel('agent.approval.denyOnce')} 拒绝  ${keyLabel('agent.approval.denySession')} 本会话拒绝  ${keyLabel('agent.approval.denyAlways')} 总是拒绝  ${keyLabel('agent.approval.abort')} 中止`,
  ];
}

export function footerText(): string {
  return `${keyLabel('agent.interrupt')} 中断 · ${keyLabel('agent.chats')} 会话 · ${keyLabel('tui.input.submit')} 发送 · /help`;
}

export function draftLine(draft: string, cursor: number): string {
  const { before, head, after } = splitAtCursor(draft, cursor);
  if (draft.length === 0) return `> ${CURSOR_MARKER}${caret} ${draftHint()}`;
  return `> ${before}${CURSOR_MARKER}${caret}${head}${after}`;
}

export function composerRows(draft: string, columns: number): number {
  const width = Math.max(1, columns);
  const shown = draft.length > 0 ? draft : `▍ ${draftHint()}`;
  let rows = 0;
  for (const line of shown.split('\n')) {
    rows += Math.max(1, Math.ceil(displayWidth(`> ${line}`) / width));
  }
  return Math.min(8, rows);
}

export const readOnlyText = '只读 · 另一个进程正在运行';

export function visibleText(lines: string[]): string {
  return lines.map((line) => line.trimEnd()).join('\n');
}

export function assistantLines(source: string): string[] {
  const segments = splitMessageWithProposedPlans(source);
  if (!segments.some((seg) => seg.kind === 'plan')) {
    return plainMarkdown(source).split('\n');
  }
  const out: string[] = [];
  for (const seg of segments) {
    if (seg.kind === 'markdown') {
      const trimmed = seg.content.trim();
      if (trimmed) out.push(...plainMarkdown(trimmed).split('\n'));
      continue;
    }
    const header = `▍ 计划 · ${seg.plan.title ?? '实施方案'}`;
    out.push(header);
    const body = seg.plan.bodyMarkdown || seg.plan.markdown;
    for (const row of plainMarkdown(body).split('\n')) {
      out.push(row.length > 0 ? `▍ ${row}` : '▍');
    }
  }
  return out.length > 0 ? out : [''];
}

function screenLines(screen: TuiScreen): string[] {
  const lines = [`${screen.product} · ${screen.title} · ${screen.modelName}`];
  if (screen.help) {
    lines.push(...helpLines());
  } else if (screen.chats) {
    lines.push('会话');
    for (const chat of screen.chats) lines.push(chatText(chat));
  } else {
    for (const line of screen.lines) {
      if (line.kind === 'tool') lines.push(...toolBlock(line));
      else if (line.kind === 'reasoning') lines.push(...reasoningBlock(line));
      else if (line.kind === 'user') lines.push(`user ${line.text ?? ''}`);
      else lines.push(...assistantLines(line.text ?? ''));
    }
  }
  if (!screen.help && !screen.chats) lines.push(...childLines(screen.children ?? []));
  lines.push(...bannerLines(screen));
  if (screen.readOnly) lines.push(readOnlyText);
  if (screen.approval) lines.push(...approvalLines(screen.approval));
  if (screen.ask) lines.push(`追问 ${screen.ask.prompt}`);
  for (const pick of screen.picks ?? []) lines.push(pickText(pick));
  const attached = attachmentText(screen.attachments ?? []);
  if (attached) lines.push(attached);
  for (const item of screen.queued ?? []) lines.push(`排队 ${item}`);
  if (screen.search) lines.push(screen.search);
  lines.push(draftLine(screen.draft, screen.cursor));
  const project = projectStatusLine(screen);
  if (project) lines.push(project);
  if (screen.status) lines.push(screen.status);
  lines.push(footerText());
  return lines;
}

/** 状态行最左侧是无人值守提示，后面用竖线和项目、规则接在同一行。 */
export function projectStatusLine(screen: TuiScreen): string {
  let approval = '';
  if (screen.permission === 'auto' && screen.approvalPolicy === 'allow-all') {
    approval = cliText('tui.approvalClosed');
  } else if (screen.permission !== 'auto' && screen.approvalPolicy === 'allow-read') {
    approval = cliText('tui.approvalRead');
  }
  return [approval, screen.projectLabel, screen.ruleLabel]
    .filter((line) => line && line.length > 0)
    .join(' │ ');
}

export function bannerLines(screen: TuiScreen): string[] {
  const lines: string[] = [];
  if (!screen.help && !screen.chats) {
    if (screen.notice) lines.push(screen.notice);
    if (screen.goal) lines.push(goalText(screen.goal));
    if ((screen.loops?.length ?? 0) > 0) {
      lines.push(`Loop · ${screen.loops!.length} 个运行中`);
    }
    for (const todo of screen.todos ?? []) lines.push(todoText(todo));
    const tail = screen.lines[screen.lines.length - 1];
    if (tail && tail.kind === 'assistant' && !tail.streaming && tail.text) {
      const plan = extractLatestProposedPlan(tail.text);
      if (plan?.complete) {
        lines.push('计划就绪 · /exec 原地执行 · /exec new 新会话执行');
      }
    }
  }
  if (screen.mode === 'plan') lines.push('模式 计划');
  if (screen.permission === 'auto' && screen.approvalPolicy !== 'allow-all') {
    lines.push('权限 本会话自动');
  }
  if (screen.permission === 'read') lines.push('权限 只读');
  for (const row of screen.panel ?? []) lines.push(row);
  return lines;
}

function goalText(goal: NonNullable<TuiScreen['goal']>): string {
  const objective = goal.objective.length > 48
    ? `${goal.objective.slice(0, 47)}…`
    : goal.objective;
  if (goal.phase === 'blocked') {
    return `目标 · 阻塞 · ${objective}${goal.blockedReason ? ` · ${goal.blockedReason}` : ''}`;
  }
  if (goal.phase === 'paused') return `目标 · 暂停 · ${objective}`;
  if (goal.phase === 'complete') return `目标 · 完成 · ${objective}`;
  return `目标 · ${objective} · 第 ${goal.turns} 轮`;
}

function todoText(todo: { content: string; status: 'pending' | 'in_progress' | 'completed' }): string {
  if (todo.status === 'completed') return `✓ ${todo.content}`;
  if (todo.status === 'in_progress') return `▸ ${todo.content}`;
  return `○ ${todo.content}`;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    width += code > 0xff ? 2 : 1;
  }
  return width;
}

class PlainLine implements Component {
  constructor(private readonly text: string) {}

  invalidate(): void {}

  render(width: number): string[] {
    return new Text(this.text.length > 0 ? this.text : ' ', 0, 0).render(width);
  }
}

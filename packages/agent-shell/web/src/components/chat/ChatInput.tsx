import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useNavigate } from 'react-router-dom';
import {
  LuArrowUp,
  LuBot,
  LuChevronDown,
  LuInfinity,
  LuSquare,
  LuBlocks,
  LuPlug,
  LuFile,
  LuPlus,
  LuX,
  LuListChecks,
  LuMessageSquare,
} from 'react-icons/lu';
import type { LocalChat, LocalChatAgent } from '@/lib/local-api';
import type { ExecPolicy } from '@/lib/exec-policy';
import { getWebChatModes, hostToolCapability, settingsChrome } from '@/lib/host-tools';
import {
  hostClipboardAvailable,
  releaseComposerPasteTarget,
  requestHostPaste,
  setComposerPasteTarget,
  type HostClipboardFile,
} from '@/lib/host-paste';
import { attachmentFromPath, type AttachmentFile } from '@/lib/attachments';
import { dropPointHitsRect, hostFileDropAvailable, listenHostFileDrop } from '@/lib/host-file-drop';
import type { SteerOutcome } from '@steerable/agent-ui';
import { t } from '@/i18n';
import { agentDescription, agentLabel } from '@/i18n/agent-label';
import {
  isHiddenSlashSkill,
  resolveSlashTool,
  SLASH_TOKEN_PATTERN,
  useSlashSources,
  type McpPromptItem,
  type McpResourceItem,
  type McpToolItem,
  type SkillItem,
} from '@/lib/slash-sources';
import { useAskUserPrompt } from './AskUserPromptProvider';
import { AskUserQuestionMenu } from './AskUserQuestionMenu';
import { childAwaitingInput, type ChildInfo } from './orchestration-children-model';
import { useApprovalPrompt } from './ApprovalPromptProvider';
import { ApprovalPromptMenu } from './ApprovalModal';
import { ExecPolicyPicker } from './ExecPolicyPicker';

export type ChatMode = 'agent' | 'plan';
export type { ExecPolicy, McpToolItem, SkillItem };

/**
 * ChatInput — Tier-1 port of `deeppath`'s ChatInput.
 *
 * Coverage (Phase 2a):
 *   - Bordered card container with shadow-sm + rounded-lg (matches the cloud
 *     product's `chat-input-box`).
 *   - Auto-growing rich text input (1 → 8 lines) that grows as the user types.
 *   - `Enter` to send, `Shift+Enter` for newline (`Cmd/Ctrl+Enter` also sends;
 *     while streaming, Enter queues and Cmd/Ctrl+Enter steers the current turn).
 *   - Send button on the right; turns into a Stop button when streaming.
 *   - Externally-controlled value (`LocalChatPanel` lifts it so EmptyChat can
 *     inject prompts via `setAndFocusInputMessage`).
 *
 * Phase 2b additions:
 *   - Agent picker in the meta row above the input box (next to the project
 *     badge). Clicking an expert switches who this composer talks to
 *     (`onSelectAgent`). Extra experts are still added by typing `@` in the
 *     input.
 *   - Settings gear — fires `onOpenSettings` so the parent (LocalChatPanel /
 *     AgentPage) can open the LocalLlmSettingsModal. Keeping modal ownership
 *     out of ChatInput avoids dragging state up just so this component can
 *     mount it.
 *
 * Deferred:
 *   - Multi-agent / runtime model picker (cloud product's ChatToolbar).
 *   - `FileUpload` + drag-and-drop overlay.
 *   - `AutomationAlert` (banner for upload progress / automation triggers).
 *   - Compact-mode responsive layout.
 */

// Empty field should read as two lines of space. Two lines of text measure
// 40px (`pt-2` + two 16px line boxes) and still look like one row, so the
// floor is one line box taller.
const MIN_HEIGHT_PX = 56;
const MAX_HEIGHT_PX = 220;
const MENTION_PATTERN = /(@[^\s@]+)/g;
const MAX_MENTION_SUGGESTIONS = 8;

// macOS uses ⌘; Linux/Windows users see ⌃ instead so the tooltip matches the
// shortcut they can actually press. We detect via `navigator.platform` —
// `userAgent` works too but is more brittle as Apple drops Mac branding.
const IS_MAC =
  typeof navigator !== 'undefined' &&
  /Mac|iPod|iPhone|iPad/.test(navigator.platform || '');
const MOD_KEY_LABEL = IS_MAC ? '⌘' : 'Ctrl';

export interface ChatInputHandle {
  focus: () => void;
  focusAtEnd: () => void;
  /** Commit a pending browser edit before an outside control changes the draft. */
  flushPendingInput: () => void;
  /** Focus the last bracketed slot in the appended template, or the end of the editor. */
  focusTemplateSlot?: (template?: string) => void;
}

export interface ChatInputProps {
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void | Promise<void>;
  onCancel?: () => void;
  /**
   * R7-3: this turn's sub-agents. Only used to say which child a structured
   * question came from, so the answer's owner is visible while several agents
   * are running.
   */
  orchestrationChildren?: ChildInfo[];
  /**
   * 轮中插队（streaming 期间 ⌘/Ctrl+Enter）：优先把文本注入运行中的回合；注入
   * 失败由 hook 兜底——回合仍在跑则排入 W6-2 follow-up 队列（'queued'，
   * 本组件提示"已改为排队"），回合恰好已结束则作为新消息直接发出
   * （'sent'）。三种结果消息都已落地，调用方据此清空草稿。
   */
  onSteer?: (text: string) => Promise<SteerOutcome>;
  /**
   * W6-2 follow-up 队列：streaming 期间按 Enter 把当前文本排入待发队列，
   * 本轮结束后自动作为下一轮发出（与 ⌘/Ctrl+Enter 的轮中插队相对）。
   */
  onFollowUp?: (text: string) => void;
  /** 当前排队待发的 follow-up 文本（用于在输入框上方展示待发队列）。 */
  pendingFollowUps?: string[];
  /** 撤回第 N 条排队中的 follow-up。 */
  onRemoveFollowUp?: (index: number) => void;
  isStreaming?: boolean;
  disabled?: boolean;
  placeholder?: string;
  /** Active agent for this chat. */
  currentAgent?: LocalChatAgent | null;
  /** Agent catalog for the meta-row selector above the input box. */
  agents?: LocalChatAgent[];
  /** Recent chats that can be referenced with @. */
  chats?: LocalChat[];
  /** Shared selection used for the next new chat. */
  selectedAgentId?: string | null;
  /** Called when the user chooses an agent from the meta-row selector. */
  onSelectAgent?: (agentId: string) => void | Promise<void>;
  /** Settings gear callback. When unset, the gear button is hidden. */
  onOpenSettings?: () => void;
  /** Extra controls on the right toolbar (legacy alias for `toolbarTrailing`). */
  toolbarExtras?: ReactNode;
  /** Right-side toolbar controls rendered between the Plan switch and Send button (e.g. ModelPicker + ContextUsagePill). */
  toolbarTrailing?: ReactNode;
  /**
   * Composer presentation variant:
   * - `'hero'`: New-chat landing page with WorkBuddy-style two-tier white card + lower config tray;
   * - `'chat'`: Active conversation single-card layout (collapses default single-agent meta row);
   * - `undefined`: Standalone default preserving explicit `composer-meta-row` slots.
   */
  layoutVariant?: 'hero' | 'chat';
  /** Slot for project picker/badge (in hero tray for `'hero'`, left toolbar for `'chat'`, or meta row when unset). */
  leadingChrome?: ReactNode;
  /** Slot in the composer meta row above the input box, right-aligned (e.g. SessionOrchestrationFlow). */
  trailingChrome?: ReactNode;
  /** Current chat mode. When unset the toggle is hidden (defaults to 'agent'). */
  mode?: ChatMode;
  /** Called when the user switches between Agent / Plan mode. */
  onModeChange?: (mode: ChatMode) => void;
  /** 命令沙箱档（工作区 / 完整权限）。未传 onChange 时不显示选择器。 */
  execPolicy?: ExecPolicy;
  /** Called when the user switches the per-turn exec sandbox policy. */
  onExecPolicyChange?: (policy: ExecPolicy) => void;
  /** Attached files (drag-and-drop / file picker). */
  files?: AttachmentFile[];
  /** Callback when files change */
  onFilesChange?: (files: AttachmentFile[]) => void;
  /** Structured @ references selected from the input menu. */
  onMentionReferencesChange?: (references: MentionReference[]) => void;
  /** Local skills for slash command autocomplete and chip rendering. */
  skills?: SkillItem[];
  /** MCP tools for slash command autocomplete and chip rendering. */
  mcpTools?: McpToolItem[];
  /** Chat this composer belongs to. Ask-user cards for other chats stay hidden. */
  chatId?: string | null;
}

export type MentionReference = {
  type: 'agent' | 'chat' | 'skill' | 'mcp' | 'mcp-resource';
  id: string;
  label: string;
};

type MentionSuggestion = MentionReference & {
  description?: string | null;
  color?: string | null;
};

type MentionQuery = {
  start: number;
  end: number;
  query: string;
};

// ── "/" 触发器：本地技能 + MCP 工具 + MCP 提示模板 ─────────────────────────
// 三类候选混排在同一个弹层里（技能在前、MCP 工具次之、MCP 提示模板在后，分组标题隔开），
// 选中后统一把 insertToken 以 "/<token> " 形式写回输入框。MCP token 即
// 后端一等工具名 mcp__<serverKey>__<toolName> 或提示模板 mcp_prompt__<serverKey>__<promptName>。
// 候选清单与内置技能的隐藏规则由 `@/lib/slash-sources` 单点持有，消息气泡
// 里的工具卡片走同一份数据。

type SlashSuggestion =
  | {
      kind: 'command';
      insertToken: string;
      label: string;
      description: string;
      targetMode: ChatMode;
    }
  | { kind: 'skill'; insertToken: string; skill: SkillItem }
  | { kind: 'mcp'; insertToken: string; mcp: McpToolItem }
  | { kind: 'mcp-prompt'; insertToken: string; prompt: McpPromptItem };

type MentionChipRange = {
  start: number;
  end: number;
  text: string;
  ref?: MentionReference;
};

function mentionChipClassName(ref?: MentionReference): string {
  const base = 'rounded-agent-sm px-1.5 py-0.5 font-medium';
  if (ref?.type === 'agent') {
    return `${base} bg-indigo-500/10 text-indigo-600 outline outline-1 outline-indigo-500/20 -outline-offset-1 dark:bg-indigo-500/20 dark:text-indigo-400`;
  }
  if (ref?.type === 'chat') {
    return `${base} bg-emerald-500/10 text-emerald-600 outline outline-1 outline-emerald-500/20 -outline-offset-1 dark:bg-emerald-500/20 dark:text-emerald-400`;
  }
  if (ref?.type === 'skill') {
    return `${base} bg-amber-500/10 text-amber-600 outline outline-1 outline-amber-500/20 -outline-offset-1 dark:bg-amber-500/20 dark:text-amber-400`;
  }
  if (ref?.type === 'mcp' || ref?.type === 'mcp-resource') {
    return `${base} bg-sky-500/10 text-sky-600 outline outline-1 outline-sky-500/20 -outline-offset-1 dark:bg-sky-500/20 dark:text-sky-400`;
  }
  return `${base} bg-agent-foreground/10 text-agent-foreground`;
}

function isIgnoredEditorBr(root: HTMLElement, br: HTMLBRElement): boolean {
  if (
    br.hasAttribute('data-empty-scaffold') ||
    br.hasAttribute('data-editor-sentinel')
  ) {
    return true;
  }
  return (
    (root.textContent ?? '') === '' &&
    root.querySelectorAll('br').length === 1 &&
    !root.querySelector('[data-mention-chip]')
  );
}

function getEditableText(element: HTMLDivElement): string {
  let out = '';
  const walk = (node: Node) => {
    if (
      node instanceof HTMLElement &&
      (node.getAttribute('contenteditable') === 'false' || node.tagName === 'BUTTON')
    ) {
      out += (node.textContent ?? '').replace(/\u00a0/g, ' ');
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node.textContent ?? '').replace(/\u00a0/g, ' ');
      return;
    }
    if (node instanceof HTMLBRElement) {
      if (!isIgnoredEditorBr(element, node)) {
        out += '\n';
      }
      return;
    }
    for (const child of Array.from(node.childNodes)) {
      walk(child);
    }
  };
  walk(element);
  return out;
}
function isEditorDomEmpty(editor: HTMLDivElement): boolean {
  return getEditableText(editor).length === 0;
}

function hasEmptyImeScaffold(editor: HTMLDivElement): boolean {
  if (!isEditorDomEmpty(editor)) return false;
  const hasTextNode = Array.from(editor.childNodes).some(
    (node) => node.nodeType === Node.TEXT_NODE,
  );
  return hasTextNode && Boolean(editor.querySelector('br'));
}

function parseMentionSegments(
  value: string,
  mentionReferences: MentionReference[] = [],
  agents: LocalChatAgent[] = [],
  chats: LocalChat[] = [],
  skills: SkillItem[] = [],
  mcpTools: McpToolItem[] = [],
): Array<
  | { type: 'text'; text: string }
  | { type: 'br' }
  | { type: 'mention'; start: number; end: number; text: string; ref?: MentionReference }
> {
  const segments: Array<
    | { type: 'text'; text: string }
    | { type: 'br' }
    | { type: 'mention'; start: number; end: number; text: string; ref?: MentionReference }
  > = [];
  const lines = value.split('\n');
  let lineStartIdx = 0;

  lines.forEach((line, lineIndex) => {
    let lastIndex = 0;
    const ranges: MentionChipRange[] = [];

    mentionReferences.forEach((ref) => {
      const prefix = ref.type === 'skill' || ref.type === 'mcp' ? '/' : '@';
      const token = `${prefix}${ref.label}`;
      let from = 0;
      while (from < line.length) {
        const start = line.indexOf(token, from);
        if (start === -1) break;
        const end = start + token.length;
        if (!ranges.some((range) => start < range.end && end > range.start)) {
          ranges.push({ start, end, text: token, ref });
        }
        from = end;
      }
    });

    line.replace(MENTION_PATTERN, (match, _mention, offset) => {
      const end = offset + match.length;
      if (!ranges.some((range) => offset < range.end && end > range.start)) {
        const name = match.slice(1);
        const agent = agents.find((a) => a.name === name || a.slug === name);
        const chat = chats.find((c) => (c.title || t('Untitled chat')) === name);
        const ref: MentionReference | undefined = agent
          ? { type: 'agent', id: agent.id, label: agent.name }
          : chat
            ? { type: 'chat', id: chat.id, label: chat.title || t('Untitled chat') }
            : undefined;

        ranges.push({ start: offset, end, text: match, ref });
      }
      return match;
    });

    const slashRegex = new RegExp(SLASH_TOKEN_PATTERN.source, 'g');
    let slashMatch: RegExpExecArray | null;
    while ((slashMatch = slashRegex.exec(line)) !== null) {
      const fullMatch = slashMatch[0];
      const token = slashMatch[1];
      const offset = slashMatch.index + (fullMatch.length - token.length);
      const end = offset + token.length;

      if (ranges.some((range) => offset < range.end && end > range.start)) continue;

      const ref = resolveSlashTool(token.slice(1), skills, mcpTools);
      if (ref) ranges.push({ start: offset, end, text: token, ref });
    }

    ranges.sort((a, b) => a.start - b.start);

    ranges.forEach((range) => {
      if (range.start > lastIndex) {
        segments.push({ type: 'text', text: line.slice(lastIndex, range.start) });
      }

      const globalStart = lineStartIdx + range.start;
      const globalEnd = lineStartIdx + range.end;

      segments.push({
        type: 'mention',
        start: globalStart,
        end: globalEnd,
        text: range.text,
        ref: range.ref,
      });
      lastIndex = range.end;
    });

    if (lastIndex < line.length) {
      segments.push({ type: 'text', text: line.slice(lastIndex) });
    }
    if (lineIndex < lines.length - 1) {
      segments.push({ type: 'br' });
    }
    lineStartIdx += line.length + 1;
  });

  return segments;
}

function createEditorSentinelBr(): HTMLBRElement {
  const br = document.createElement('br');
  br.setAttribute('data-editor-sentinel', 'true');
  return br;
}

/**
 * Empty editors need a text node (IME marked-text attachment) plus a `<br>`
 * (caret height). Replacing this while focused kills the first Pinyin letter.
 */
function writeEditorValue(
  editor: HTMLDivElement,
  next: string,
  mentionReferences: MentionReference[] = [],
  agents: LocalChatAgent[] = [],
  chats: LocalChat[] = [],
  onRemoveMention?: (start: number, end: number, ref?: MentionReference) => void,
  skills: SkillItem[] = [],
  mcpTools: McpToolItem[] = [],
) {
  if (next.length === 0) {
    const scaffoldBr = document.createElement('br');
    scaffoldBr.setAttribute('data-empty-scaffold', 'true');
    editor.replaceChildren(document.createTextNode(''), scaffoldBr);
    return;
  }

  const segments = parseMentionSegments(next, mentionReferences, agents, chats, skills, mcpTools);
  const hasMentions = segments.some((s) => s.type === 'mention');
  if (!hasMentions) {
    const nodes: Node[] = [document.createTextNode(next)];
    if (next.endsWith('\n')) {
      nodes.push(createEditorSentinelBr());
    }
    editor.replaceChildren(...nodes);
    return;
  }

  const nodes: Node[] = [];
  segments.forEach((seg) => {
    if (seg.type === 'text') {
      nodes.push(document.createTextNode(seg.text));
    } else if (seg.type === 'br') {
      nodes.push(document.createElement('br'));
    } else {
      const isAgent = seg.ref?.type === 'agent';
      const isChat = seg.ref?.type === 'chat';
      const isSkill = seg.ref?.type === 'skill';
      const isMcp = seg.ref?.type === 'mcp';
      const removeLabel = t('Remove {name}', { name: seg.text });

      const chip = document.createElement('button');
      chip.type = 'button';
      chip.contentEditable = 'false';
      chip.setAttribute('data-mention-chip', '');
      chip.setAttribute('data-mention-type', seg.ref?.type ?? 'plain');
      chip.setAttribute('data-testid', `mention-chip-${seg.ref?.id ?? seg.text}`);
      chip.setAttribute('aria-label', removeLabel);
      chip.setAttribute('title', removeLabel);
      chip.tabIndex = -1;
      chip.className = `group relative inline-flex items-center cursor-pointer select-none align-baseline ${mentionChipClassName(seg.ref)}`;

      chip.onmousedown = (event) => {
        event.preventDefault();
        event.stopPropagation();
      };
      chip.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        onRemoveMention?.(seg.start, seg.end, seg.ref);
      };

      if (isSkill) {
        const iconSpan = document.createElement('span');
        iconSpan.setAttribute('aria-hidden', 'true');
        iconSpan.className = 'pointer-events-none mr-1 inline-flex items-center shrink-0 text-amber-600 dark:text-amber-400';
        iconSpan.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-3 w-3"><rect width="7" height="7" x="14" y="3" rx="1"/><path d="M10 21V8a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1H3"/></svg>';
        chip.appendChild(iconSpan);
      } else if (isMcp) {
        const iconSpan = document.createElement('span');
        iconSpan.setAttribute('aria-hidden', 'true');
        iconSpan.className = 'pointer-events-none mr-1 inline-flex items-center shrink-0 text-sky-600 dark:text-sky-400';
        iconSpan.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-3 w-3"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>';
        chip.appendChild(iconSpan);
      }

      chip.appendChild(document.createTextNode(seg.text));

      if (onRemoveMention) {
        const removeSpan = document.createElement('span');
        removeSpan.setAttribute('data-mention-remove', '');
        removeSpan.className = `pointer-events-none absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full text-white opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 ${
          isAgent
            ? 'bg-indigo-500'
            : isChat
              ? 'bg-emerald-500'
              : isSkill
                ? 'bg-amber-500'
                : isMcp
                  ? 'bg-sky-500'
                  : 'bg-agent-muted-foreground'
        }`;
        removeSpan.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="h-2.5 w-2.5"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
        chip.appendChild(removeSpan);
      }

      nodes.push(chip);
    }
  });

  const last = nodes[nodes.length - 1];
  if (last instanceof HTMLButtonElement) {
    nodes.push(document.createTextNode(''));
  } else if (next.endsWith('\n')) {
    nodes.push(document.createTextNode(''), createEditorSentinelBr());
  }

  editor.replaceChildren(...nodes);
}

function placeCaretInEmptyEditor(editor: HTMLDivElement) {
  const text = Array.from(editor.childNodes).find(
    (node): node is Text => node.nodeType === Node.TEXT_NODE,
  );
  if (!text) return;
  const range = document.createRange();
  range.setStart(text, 0);
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function updateEditorHeight(editor: HTMLDivElement) {
  editor.style.height = 'auto';
  const next = Math.min(Math.max(editor.scrollHeight, MIN_HEIGHT_PX), MAX_HEIGHT_PX);
  editor.style.height = `${next}px`;
}

function domNodeTextLength(root: HTMLDivElement, node: Node): number {
  if (
    node instanceof HTMLElement &&
    (node.getAttribute('contenteditable') === 'false' || node.tagName === 'BUTTON')
  ) {
    return (node.textContent ?? '').length;
  }
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent?.length ?? 0;
  }
  if (node instanceof HTMLBRElement) {
    return isIgnoredEditorBr(root, node) ? 0 : 1;
  }
  let sum = 0;
  for (const child of Array.from(node.childNodes)) {
    sum += domNodeTextLength(root, child);
  }
  return sum;
}

function domPointToTextOffset(root: HTMLDivElement, container: Node, offset: number): number {
  let acc = 0;
  let found = false;

  const walk = (node: Node): boolean => {
    if (node === container) {
      if (node.nodeType === Node.TEXT_NODE) {
        acc += Math.min(Math.max(offset, 0), node.textContent?.length ?? 0);
      } else if (
        node instanceof HTMLElement &&
        (node.getAttribute('contenteditable') === 'false' || node.tagName === 'BUTTON')
      ) {
        acc += offset > 0 ? (node.textContent ?? '').length : 0;
      } else if (node instanceof HTMLBRElement) {
        acc += offset > 0 && !isIgnoredEditorBr(root, node) ? 1 : 0;
      } else {
        const children = Array.from(node.childNodes);
        const bound = Math.min(Math.max(offset, 0), children.length);
        for (let i = 0; i < bound; i += 1) {
          acc += domNodeTextLength(root, children[i]);
        }
      }
      found = true;
      return true;
    }

    if (
      node instanceof HTMLElement &&
      (node.getAttribute('contenteditable') === 'false' || node.tagName === 'BUTTON')
    ) {
      if (node.contains(container)) {
        acc += (node.textContent ?? '').length;
        found = true;
        return true;
      }
      acc += (node.textContent ?? '').length;
      return false;
    }

    if (node.nodeType === Node.TEXT_NODE) {
      acc += node.textContent?.length ?? 0;
      return false;
    }

    if (node instanceof HTMLBRElement) {
      acc += isIgnoredEditorBr(root, node) ? 0 : 1;
      return false;
    }

    for (const child of Array.from(node.childNodes)) {
      if (walk(child)) return true;
    }
    return false;
  };

  walk(root);
  return found ? acc : getEditableText(root).length;
}

function offsetFromPoint(root: HTMLDivElement, x: number, y: number): number | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(x, y);
    if (!pos || !root.contains(pos.offsetNode)) return null;
    return domPointToTextOffset(root, pos.offsetNode, pos.offset);
  }
  const range = doc.caretRangeFromPoint?.(x, y);
  if (!range || !root.contains(range.startContainer)) return null;
  return domPointToTextOffset(root, range.startContainer, range.startOffset);
}

function getSelectionOffsets(root: HTMLDivElement): { start: number; end: number } {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    const end = getEditableText(root).length;
    return { start: end, end };
  }

  const range = selection.getRangeAt(0);
  if (
    !root.contains(range.startContainer) ||
    !root.contains(range.endContainer)
  ) {
    const end = getEditableText(root).length;
    return { start: end, end };
  }

  return {
    start: domPointToTextOffset(root, range.startContainer, range.startOffset),
    end: domPointToTextOffset(root, range.endContainer, range.endOffset),
  };
}

function caretRangeAtOffset(root: HTMLDivElement, offset: number): Range {
  const range = document.createRange();
  let remaining = offset;
  let placed = false;

  const walk = (node: Node): boolean => {
    if (
      node instanceof HTMLElement &&
      (node.getAttribute('contenteditable') === 'false' || node.tagName === 'BUTTON')
    ) {
      const len = node.textContent?.length ?? 0;
      if (remaining === 0) {
        range.setStartBefore(node);
        range.collapse(true);
        placed = true;
        return true;
      }
      if (remaining <= len) {
        range.setStartAfter(node);
        range.collapse(true);
        placed = true;
        return true;
      }
      remaining -= len;
      return false;
    }

    if (node.nodeType === Node.TEXT_NODE) {
      const textLength = node.textContent?.length ?? 0;
      if (remaining <= textLength) {
        range.setStart(node, remaining);
        range.collapse(true);
        placed = true;
        return true;
      }
      remaining -= textLength;
      return false;
    }

    if (node instanceof HTMLBRElement) {
      if (isIgnoredEditorBr(root, node)) {
        return false;
      }
      if (remaining === 0) {
        range.setStartBefore(node);
        range.collapse(true);
        placed = true;
        return true;
      }
      if (remaining === 1) {
        range.setStartAfter(node);
        range.collapse(true);
        placed = true;
        return true;
      }
      remaining -= 1;
      return false;
    }

    for (const child of Array.from(node.childNodes)) {
      if (walk(child)) return true;
    }
    return false;
  };

  walk(root);

  if (!placed) {
    range.selectNodeContents(root);
    range.collapse(false);
  }

  return range;
}

function setCaretOffset(root: HTMLDivElement, start: number, end = start) {
  const range = caretRangeAtOffset(root, start);
  if (start !== end) {
    const endpoint = caretRangeAtOffset(root, end);
    range.setEnd(endpoint.startContainer, endpoint.startOffset);
  }
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function getMentionQuery(value: string, caretOffset: number): MentionQuery | null {
  const beforeCaret = value.slice(0, caretOffset);
  const tokenStart = beforeCaret.search(/(?:^|\s)@\S*$/);
  if (tokenStart === -1) return null;

  const prefix = beforeCaret[tokenStart];
  const start = prefix === '@' ? tokenStart : tokenStart + 1;
  const token = value.slice(start, caretOffset);
  if (!token.startsWith('@')) return null;

  return {
    start,
    end: caretOffset,
    query: token.slice(1).toLowerCase(),
  };
}

/**
 * "/" 技能 token 检测 — 与 getMentionQuery 同构，基于光标位置而不是整个
 * 输入框内容，所以输入框已有文字时在任意位置输入 "/" 也能触发技能池。
 * token 必须出现在行首或空白之后（排除 "C:/path"、"https://" 这类路径 /
 * URL 中间的斜杠），且 token 内不允许再出现 "/"（排除 "/mnt/c" 这类路径）。
 */
function getSlashQuery(value: string, caretOffset: number): MentionQuery | null {
  const beforeCaret = value.slice(0, caretOffset);
  const tokenStart = beforeCaret.search(/(?:^|\s)\/[^\s/]*$/);
  if (tokenStart === -1) return null;

  const prefix = beforeCaret[tokenStart];
  const start = prefix === '/' ? tokenStart : tokenStart + 1;
  const token = value.slice(start, caretOffset);
  if (!token.startsWith('/')) return null;

  return {
    start,
    end: caretOffset,
    query: token.slice(1).toLowerCase(),
  };
}

function getMentionRanges(
  val: string,
  refs: MentionReference[],
): Array<{ start: number; end: number; ref: MentionReference }> {
  const ranges: Array<{ start: number; end: number; ref: MentionReference }> = [];
  if (refs.length === 0) return ranges;

  const lines = val.split('\n');
  let lineStartIdx = 0;

  const sortedRefs = [...refs].sort((a, b) => b.label.length - a.label.length);

  lines.forEach((line) => {
    const lineRanges: Array<{ start: number; end: number; ref: MentionReference }> = [];

    sortedRefs.forEach((ref) => {
      const prefix = ref.type === 'skill' || ref.type === 'mcp' ? '/' : '@';
      const tokenWithSpace = `${prefix}${ref.label} `;
      const tokenWithoutSpace = `${prefix}${ref.label}`;

      // Search for token with space first
      let from = 0;
      while (from < line.length) {
        const start = line.indexOf(tokenWithSpace, from);
        if (start === -1) break;
        const end = start + tokenWithSpace.length;
        if (!lineRanges.some((r) => start < r.end && end > r.start)) {
          lineRanges.push({
            start: lineStartIdx + start,
            end: lineStartIdx + end,
            ref,
          });
        }
        from = end;
      }

      // Search for token without space
      from = 0;
      while (from < line.length) {
        const start = line.indexOf(tokenWithoutSpace, from);
        if (start === -1) break;
        const end = start + tokenWithoutSpace.length;
        if (!lineRanges.some((r) => start < r.end && end > r.start)) {
          lineRanges.push({
            start: lineStartIdx + start,
            end: lineStartIdx + end,
            ref,
          });
        }
        from = end;
      }
    });

    ranges.push(...lineRanges);
    lineStartIdx += line.length + 1; // +1 for \n
  });

  return ranges;
}

/** 截图粘贴常见的空名 / `image.png`，同一秒再贴会按文件名被去重掉。 */
const GENERIC_CLIPBOARD_IMAGE_NAME =
  /^(image|clipboard|pasted-image|blob)(\.[a-z0-9]+)?$/i;

const IMAGE_MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
};

function clipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const fromItems: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file) fromItems.push(file);
  }
  if (fromItems.length > 0) return fromItems;
  return Array.from(data.files ?? []);
}

function clipboardPlainText(data: DataTransfer | null): string {
  if (!data) return '';
  // `text/plain` before any other type: older WebKit clears plain text
  // if `text/html` is read first.
  return data.getData('text/plain') || data.getData('text') || '';
}

function clipboardOf(event: ClipboardEvent<HTMLDivElement>): DataTransfer | null {
  const native = event.nativeEvent as { clipboardData?: DataTransfer | null };
  return native.clipboardData ?? event.clipboardData ?? null;
}

function fileFromHostClipboard(file: HostClipboardFile): File | null {
  if (!file.dataBase64) return null;
  let binary: string;
  try {
    binary = atob(file.dataBase64);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new File([bytes], file.name || 'image.png', {
    type: file.mime || 'application/octet-stream',
  });
}

function namePastedImage(file: File, serial: number, now: Date): File {
  if (!file.type.startsWith('image/')) return file;
  if (file.name.trim() && !GENERIC_CLIPBOARD_IMAGE_NAME.test(file.name.trim())) return file;
  const ext = IMAGE_MIME_EXT[file.type.toLowerCase()] ?? 'png';
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return new File([file], `pasted-${stamp}-${serial}.${ext}`, {
    type: file.type,
    lastModified: file.lastModified,
  });
}

function AttachmentChip({
  file,
  onRemove,
}: {
  file: AttachmentFile;
  onRemove: () => void;
}) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  useEffect(() => {
    const blob = file.file;
    if (!blob?.type.startsWith('image/')) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file.file]);

  return (
    <div
      className="group flex items-center gap-1.5 rounded border border-agent-border bg-agent-muted/60 px-2.5 py-1 text-xs text-agent-foreground transition-all duration-150 select-none hover:bg-agent-muted max-w-xs"
      title={file.path || file.name}
    >
      {previewUrl ? (
        <img src={previewUrl} alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
      ) : (
        <LuFile className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
      )}
      <span className="max-w-[160px] truncate font-medium">{file.name}</span>
      <button
        type="button"
        onClick={onRemove}
        className="flex h-4 w-4 items-center justify-center rounded-full text-agent-muted-foreground transition-colors hover:bg-agent-foreground/10 hover:text-agent-foreground"
        aria-label={t('Remove file {name}', { name: file.name })}
      >
        <LuX className="h-3 w-3" />
      </button>
    </div>
  );
}

export const ChatInput = forwardRef<ChatInputHandle, ChatInputProps>(
  function ChatInput(
    {
      value,
      onChange,
      onSubmit,
      onCancel,
      onSteer,
      onFollowUp,
      pendingFollowUps = [],
      onRemoveFollowUp,
      isStreaming = false,
      disabled = false,
      placeholder = t('Message the Agent...'),
      currentAgent,
      agents = [],
      chats = [],
      orchestrationChildren = [],
      selectedAgentId,
      onSelectAgent,
      onOpenSettings: _onOpenSettings,
      toolbarExtras,
      toolbarTrailing,
      layoutVariant,
      leadingChrome,
      trailingChrome,
      mode,
      onModeChange,
      execPolicy,
      onExecPolicyChange,
      files,
      onFilesChange,
      onMentionReferencesChange,
      skills: propSkills,
      mcpTools: propMcpTools,
      chatId,
    },
    ref,
  ) {
    const askUserPrompt = useAskUserPrompt(chatId);
    // R7-3: which child is waiting on the user. The card says so, so the
    // answer is not attributed to the parent's own reasoning.
    const askUserSource = childAwaitingInput(orchestrationChildren);
    const approvalPrompt = useApprovalPrompt(chatId);
    const editorVisible = !approvalPrompt?.current && !askUserPrompt?.current;
    const editorRef = useRef<HTMLDivElement>(null);
    const agentMenuRef = useRef<HTMLDivElement>(null);
    const skillOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const mentionOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const pendingCaretOffsetRef = useRef<number | null>(null);
    // Overlay editor + IME: never rewrite textContent/selection while the
    // user is composing. macOS Pinyin otherwise commits the first letter as
    // Latin instead of starting a marked-text session. Set only by real
    // composition events: WKWebView also reports keyCode 229 for committed
    // keys, with no compositionend to clear a flag guessed from keydown.
    const isComposingRef = useRef(false);
    // Last value we pushed from the editor (or accepted from the parent).
    // While focused, a matching value must not rewrite contenteditable DOM —
    // that clobber is what turns the first Pinyin letter into ASCII.
    const lastPushedValueRef = useRef(value);
    /**
     * The newest draft this composer has accepted. Edits composed from it stay
     * correct when two land in the same React commit, before `value` updates.
     */
    const latestValueRef = useRef(value);
    // Chromium can fire `input` for the first Pinyin letter *before*
    // `compositionstart`. A pending sync is tagged with this generation so
    // compositionstart can cancel it. Use a macrotask (not a microtask):
    // compositionstart often lands in a later task than `input`.
    const inputSyncGenRef = useRef(0);
    const inputSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // Some IMEs (e.g. Microsoft Pinyin, Sogou) fire `compositionend` and then
    // a `keydown` for the same Enter keystroke used to confirm the candidate,
    // with `isComposing` already `false` by the time keydown runs. Without
    // this guard that Enter falls through to the "insert newline" branch below
    // and the user ends up with a stray blank line after committing text.
    const compositionEndAtRef = useRef<number>(0);
    const enterPressedDuringCompositionRef = useRef(false);
    const swallowPostCompositionEnterRef = useRef(false);

    const fileInputRef = useRef<HTMLInputElement>(null);
    const dropBoxRef = useRef<HTMLDivElement>(null);
    const pasteSerialRef = useRef(0);
    const attachDroppedRef = useRef<(paths: string[]) => void>(() => {});
    const dragHoverRef = useRef<(hovering: boolean) => void>(() => {});
    const hostPasteFilesRef = useRef<(files: HostClipboardFile[]) => void>(() => {});
    const adoptPastedTextRef = useRef<(text: string) => void>(() => {});
    // 工具栏"空间不足时优先隐藏快捷键提示"的测量 refs，见下方 useLayoutEffect。
    const toolbarRowRef = useRef<HTMLDivElement>(null);
    const toolbarLeftRef = useRef<HTMLDivElement>(null);
    const toolbarControlsRightRef = useRef<HTMLDivElement>(null);
    const hintRef = useRef<HTMLDivElement>(null);
    const sendButtonRef = useRef<HTMLButtonElement>(null);
    const [hintsSuppressed, setHintsSuppressed] = useState(false);
    const [localFiles, setLocalFiles] = useState<AttachmentFile[]>([]);
    const actualFiles = files ?? localFiles;
    const actualOnFilesChange = onFilesChange ?? setLocalFiles;
    const [isDragging, setIsDragging] = useState(false);

    const slashSources = useSlashSources();
    const skills = useMemo(
      () => (propSkills ?? slashSources.skills).filter((s) => !isHiddenSlashSkill(s)),
      [propSkills, slashSources.skills],
    );
    const mcpTools = propMcpTools ?? slashSources.mcpTools;
    const mcpPrompts: McpPromptItem[] = slashSources.mcpPrompts ?? [];
    const mcpResources: McpResourceItem[] = slashSources.mcpResources ?? [];
    const [suggestions, setSuggestions] = useState<SlashSuggestion[]>([]);
    const [showSuggestions, setShowSuggestions] = useState(false);
    const [selectedIndex, setSelectedIndex] = useState(0);
    const [agentMenuOpen, setAgentMenuOpen] = useState(false);
    const [slashQuery, setSlashQuery] = useState<MentionQuery | null>(null);
    const [mentionQuery, setMentionQuery] = useState<MentionQuery | null>(null);
    const [selectedMentionIndex, setSelectedMentionIndex] = useState(0);
    const [mentionReferences, setMentionReferences] = useState<MentionReference[]>([]);
    // 插队降级提示：⌘/Ctrl+Enter 插队失败被兜底进 W6-2 队列时告知用户，
    // 几秒后自动消失（队列横幅本身常驻，提示只是动作反馈）。
    const [steerNotice, setSteerNotice] = useState<string | null>(null);
    const steerNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const showSteerNotice = useCallback((text: string) => {
      if (steerNoticeTimerRef.current) clearTimeout(steerNoticeTimerRef.current);
      setSteerNotice(text);
      steerNoticeTimerRef.current = setTimeout(() => setSteerNotice(null), 5000);
    }, []);

    useEffect(
      () => () => {
        if (steerNoticeTimerRef.current) clearTimeout(steerNoticeTimerRef.current);
        if (inputSyncTimerRef.current) clearTimeout(inputSyncTimerRef.current);
      },
      [],
    );

    const sortedAgents = useMemo(() => {
      return [...agents].sort((a, b) => {
        if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? -1 : 1;
        const orderA = a.sortOrder ?? 0;
        const orderB = b.sortOrder ?? 0;
        if (orderA !== orderB) return orderA - orderB;
        return a.name.localeCompare(b.name, 'zh-CN');
      });
    }, [agents]);

    const selectedAgent =
      sortedAgents.find((agent) => agent.id === selectedAgentId) ??
      currentAgent ??
      sortedAgents[0] ??
      null;

    const mentionSuggestions = useMemo<MentionSuggestion[]>(() => {
      if (!mentionQuery) return [];
      const query = mentionQuery.query;
      const matchesQuery = (text: string | null | undefined) =>
        !query || (text ?? '').toLowerCase().includes(query);

      const agentSuggestions: MentionSuggestion[] = sortedAgents
        .filter((agent) => matchesQuery(agent.name) || matchesQuery(agent.slug))
        .map((agent) => ({
          type: 'agent',
          id: agent.id,
          label: agent.name,
          description: agent.description,
          color: agent.color,
        }));

      const chatSuggestions: MentionSuggestion[] = chats
        .filter((chat) => matchesQuery(chat.title))
        .slice(0, MAX_MENTION_SUGGESTIONS)
        .map((chat) => ({
          type: 'chat',
          id: chat.id,
          label: chat.title || t('Untitled chat'),
          description: chat.updatedAt
            ? t('Past chat · {time}', { time: new Date(chat.updatedAt).toLocaleString() })
            : t('Past chat'),
        }));

      const resourceSuggestions: MentionSuggestion[] = mcpResources
        .filter(
          (res) =>
            matchesQuery(res.name) ||
            matchesQuery(res.uri) ||
            matchesQuery(res.serverName) ||
            matchesQuery(res.mentionToken),
        )
        .slice(0, MAX_MENTION_SUGGESTIONS)
        .map((res) => ({
          type: 'mcp-resource',
          id: res.mentionToken,
          label: res.mentionToken,
          description: res.description
            ? `${res.serverName} · ${res.description}`
            : `${res.serverName} · ${res.name}`,
        }));

      return [...agentSuggestions, ...chatSuggestions, ...resourceSuggestions].slice(
        0,
        MAX_MENTION_SUGGESTIONS,
      );
    }, [chats, mcpResources, mentionQuery, sortedAgents]);

    useEffect(() => {
      if (selectedMentionIndex >= mentionSuggestions.length) {
        setSelectedMentionIndex(0);
      }
    }, [mentionSuggestions.length, selectedMentionIndex]);

    useEffect(() => {
      onMentionReferencesChange?.(mentionReferences);
    }, [mentionReferences, onMentionReferencesChange]);

    useLayoutEffect(() => {
      if (!mentionQuery || mentionSuggestions.length === 0) return;
      mentionOptionRefs.current[selectedMentionIndex]?.scrollIntoView({
        block: 'nearest',
      });
    }, [mentionQuery, mentionSuggestions.length, selectedMentionIndex]);

    useLayoutEffect(() => {
      if (!showSuggestions || suggestions.length === 0) return;
      skillOptionRefs.current[selectedIndex]?.scrollIntoView({
        block: 'nearest',
      });
    }, [selectedIndex, showSuggestions, suggestions.length]);

    useEffect(() => {
      setMentionReferences((prev) =>
        prev.filter((ref) => value.includes(`@${ref.label}`)),
      );
      if (!value) {
        setMentionQuery(null);
        setSlashQuery(null);
      }
    }, [value]);

    // 外部直接改写 value（如 EmptyChat 注入提示词）不会走 handleInput，
    // slashQuery 里的偏移量可能失效——校验 token 还在原位，不在就清掉。
    useEffect(() => {
      if (!slashQuery) return;
      const token = value.slice(slashQuery.start, slashQuery.end);
      if (!token.startsWith('/') || token.slice(1).toLowerCase() !== slashQuery.query) {
        setSlashQuery(null);
      }
    }, [value, slashQuery]);

    // 弹层每次打开时刷新候选：MCP 服务/技能可能在设置里刚增删或重新连接，
    // 只在挂载时拉一次会拿到过期清单（2026-07-31 用户反馈 slash 里看不到
    // 已启动的 MCP）。首次拉取由 useSlashSources 自己完成。
    const refreshSlashSources = slashSources.refresh;
    useEffect(() => {
      if (slashQuery || mentionQuery) void refreshSlashSources();
    }, [slashQuery, mentionQuery, refreshSlashSources]);

    // 技能池由光标处的 "/" token 驱动（getSlashQuery）——输入框已有内容时
    // 在任意位置输入 "/" 同样触发，不再要求整段内容以 "/" 开头且不含空格。
    // 候选 = 本地技能 + MCP 工具，统一成 SlashSuggestion 扁平列表（键盘导航
    // 只认这个扁平顺序），渲染时再按 kind 分组加标题。
    useEffect(() => {
      if (slashQuery) {
        const query = slashQuery.query;
        const modeCommandDefs: Array<{
          insertToken: string;
          label: string;
          description: string;
          targetMode: ChatMode;
        }> =
          onModeChange && getWebChatModes().includes('plan')
            ? [
                {
                  insertToken: 'plan',
                  label: t('Plan mode'),
                  description: t('Switch to Plan mode or send a planning request'),
                  targetMode: 'plan',
                },
                {
                  insertToken: 'agent',
                  label: t('Agent mode'),
                  description: t('Switch back to Agent mode'),
                  targetMode: 'agent',
                },
              ]
            : [];
        const commandMatches: SlashSuggestion[] = modeCommandDefs
          .filter(
            (cmd) =>
              cmd.insertToken.includes(query) ||
              cmd.label.toLowerCase().includes(query) ||
              cmd.description.toLowerCase().includes(query),
          )
          .map((cmd) => ({ kind: 'command' as const, ...cmd }));

        const builtinCommandSkills: SkillItem[] = [
          {
            name: 'compact',
            displayName: t('Compact context'),
            description: t('Summarize earlier messages to free up context window space'),
            isBuiltin: true,
          },
          {
            name: 'memory',
            displayName: t('Memory settings'),
            description: t('View or edit personal preferences and project memory'),
            isBuiltin: true,
          },
          {
            name: 'refine',
            displayName: t('Remember rule'),
            description: t('Save a durable preference or project convention directly to memory'),
            isBuiltin: true,
          },
        ];
        const allSkills = [
          ...builtinCommandSkills,
          ...skills.filter(
            (s) => !builtinCommandSkills.some((b) => b.name === s.name.toLowerCase()),
          ),
        ];
        const skillMatches: SlashSuggestion[] = allSkills
          .filter(
            (s) =>
              s.name.toLowerCase().includes(query) ||
              (s.displayName && s.displayName.toLowerCase().includes(query)) ||
              (s.description && s.description.toLowerCase().includes(query))
          )
          .map((s) => ({ kind: 'skill' as const, insertToken: s.name, skill: s }));
        const mcpMatches: SlashSuggestion[] = mcpTools
          .filter(
            (t) =>
              t.toolName.toLowerCase().includes(query) ||
              t.serverName.toLowerCase().includes(query) ||
              t.token.toLowerCase().includes(query) ||
              (t.description && t.description.toLowerCase().includes(query))
          )
          .map((t) => ({ kind: 'mcp' as const, insertToken: t.token, mcp: t }));
        const mcpPromptMatches: SlashSuggestion[] = mcpPrompts
          .filter(
            (p) =>
              p.promptName.toLowerCase().includes(query) ||
              p.serverName.toLowerCase().includes(query) ||
              p.token.toLowerCase().includes(query) ||
              (p.description && p.description.toLowerCase().includes(query)),
          )
          .map((p) => ({ kind: 'mcp-prompt' as const, insertToken: p.token, prompt: p }));
        const combined = [...commandMatches, ...skillMatches, ...mcpMatches, ...mcpPromptMatches];
        setSuggestions(combined);
        setShowSuggestions(combined.length > 0);
        setSelectedIndex(0);
      } else {
        setShowSuggestions(false);
      }
    }, [slashQuery, skills, mcpTools, mcpPrompts, onModeChange]);

    // 渲染行：分组标题 + 候选项（idx 对应扁平 suggestions 的下标，供高亮/键盘导航）
    const suggestionRows = useMemo(() => {
      const rows: Array<
        { type: 'header'; label: string } | { type: 'item'; item: SlashSuggestion; idx: number }
      > = [];
      const commandGroup = suggestions.filter((s) => s.kind === 'command');
      const skillGroup = suggestions.filter((s) => s.kind === 'skill');
      const mcpGroup = suggestions.filter((s) => s.kind === 'mcp');
      const mcpPromptGroup = suggestions.filter((s) => s.kind === 'mcp-prompt');
      let idx = 0;
      if (commandGroup.length > 0) {
        rows.push({ type: 'header', label: t('Chat mode') });
        for (const c of commandGroup) rows.push({ type: 'item', item: c, idx: idx++ });
      }
      if (skillGroup.length > 0) {
        rows.push({ type: 'header', label: t('Run a local skill (Skill)') });
        for (const s of skillGroup) rows.push({ type: 'item', item: s, idx: idx++ });
      }
      if (mcpGroup.length > 0) {
        rows.push({ type: 'header', label: t('Call an MCP tool (MCP Tool)') });
        for (const s of mcpGroup) rows.push({ type: 'item', item: s, idx: idx++ });
      }
      if (mcpPromptGroup.length > 0) {
        rows.push({ type: 'header', label: t('Use an MCP prompt (MCP Prompt)') });
        for (const p of mcpPromptGroup) rows.push({ type: 'item', item: p, idx: idx++ });
      }
      return rows;
    }, [suggestions]);

    useEffect(() => {
      if (!agentMenuOpen) return;
      const handlePointerDown = (event: PointerEvent) => {
        const target = event.target;
        if (
          target instanceof Node &&
          agentMenuRef.current?.contains(target)
        ) {
          return;
        }
        setAgentMenuOpen(false);
      };
      const handleKeyDown = (event: globalThis.KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          setAgentMenuOpen(false);
        }
      };
      window.addEventListener('pointerdown', handlePointerDown);
      window.addEventListener('keydown', handleKeyDown);
      return () => {
        window.removeEventListener('pointerdown', handlePointerDown);
        window.removeEventListener('keydown', handleKeyDown);
      };
    }, [agentMenuOpen]);

    const handleSelectSuggestion = (suggestion: SlashSuggestion) => {
      const range = slashQuery ?? { start: 0, end: value.length };
      if (suggestion.kind === 'command') {
        onModeChange?.(suggestion.targetMode);
        const before = value.slice(0, range.start);
        const after = value.slice(range.end).replace(/^\s+/, '');
        const nextValue = `${before}${after}`;
        const caret = before.length;
        pendingCaretOffsetRef.current = caret;
        onChange(nextValue);
        setSlashQuery(null);
        setShowSuggestions(false);
        setTimeout(() => {
          const editor = editorRef.current;
          if (editor) {
            editor.focus();
            setCaretOffset(editor, Math.min(caret, getEditableText(editor).length));
          }
        }, 50);
        return;
      }

      const token = `/${suggestion.insertToken} `;
      // 只替换光标处的 "/xxx" token，保留输入框里已有的其它内容。
      const nextValue = `${value.slice(0, range.start)}${token}${value.slice(range.end)}`;
      const caret = range.start + token.length;
      pendingCaretOffsetRef.current = caret;
      const refType = suggestion.kind === 'skill' ? 'skill' : 'mcp';
      setMentionReferences((prev) => {
        const withoutDuplicate = prev.filter(
          (item) => !(item.type === refType && item.id === suggestion.insertToken),
        );
        return [
          ...withoutDuplicate,
          {
            type: refType,
            id: suggestion.insertToken,
            label: suggestion.insertToken,
          },
        ];
      });
      onChange(nextValue);
      setSlashQuery(null);
      setShowSuggestions(false);
      setTimeout(() => {
        const editor = editorRef.current;
        if (editor) {
          editor.focus();
          setCaretOffset(editor, Math.min(caret, getEditableText(editor).length));
        }
      }, 50);
    };

    const syncMentionQuery = (nextValue: string, caretOffset: number) => {
      const nextQuery = getMentionQuery(nextValue, caretOffset);
      setMentionQuery(nextQuery);
      if (nextQuery) {
        setSelectedMentionIndex(0);
      }
      setSlashQuery(getSlashQuery(nextValue, caretOffset));
    };

    useImperativeHandle(
      ref,
      () => ({
        focus: () => editorRef.current?.focus(),
        focusAtEnd: () => {
          const editor = editorRef.current;
          if (!editor) return;
          editor.focus();
          setCaretOffset(editor, value.length);
        },
        flushPendingInput: flushPendingInputSync,
        focusTemplateSlot: (template) => {
          const editor = editorRef.current;
          if (!editor) return;
          const text = getEditableText(editor);
          const suffix = template ?? text;
          if (!text.endsWith(suffix)) return;
          const slot = /\[[^\[\]\n]{2,60}\](?=[^\[\]]*$)/.exec(suffix);
          const start = slot ? text.length - suffix.length + slot.index : text.length;
          editor.focus();
          setCaretOffset(editor, start, start + (slot?.[0].length ?? 0));
        },
      }),
    );

    // Keep the browser-owned contentEditable DOM as plain text. React renders
    // mention chip backgrounds in the mirror layer to avoid reconciling
    // editable nodes. Never clobber glyphs from React while IME is attaching
    // or while the focused editor already owns this value.
    useLayoutEffect(() => {
      const editor = editorRef.current;
      if (!editor || isComposingRef.current) return;
      editor.removeAttribute('data-composing');
      const editorText = getEditableText(editor);
      const focused = document.activeElement === editor;
      const pendingCaretOffset = pendingCaretOffsetRef.current;
      const parentChangedValue = value !== lastPushedValueRef.current;

      // A change from the parent (a send clearing the draft, a restored draft)
      // replaces whatever edit was composed locally.
      if (parentChangedValue) latestValueRef.current = value;

      if (focused && !parentChangedValue && pendingCaretOffset === null) {
        updateEditorHeight(editor);
        return;
      }

      const needsTrailingSentinel =
        value.endsWith('\n') &&
        !editor.querySelector('br[data-editor-sentinel="true"]');

      const wrote =
        editorText !== value ||
        pendingCaretOffset !== null ||
        needsTrailingSentinel ||
        (!value && !hasEmptyImeScaffold(editor));
      if (editorText !== value || pendingCaretOffset !== null || needsTrailingSentinel) {
        writeEditorValue(
          editor,
          value,
          mentionReferences,
          agents,
          chats,
          disabled ? undefined : removeMentionToken,
          skills,
          mcpTools,
        );
      } else if (!value && !hasEmptyImeScaffold(editor)) {
        writeEditorValue(editor, '');
      }

      lastPushedValueRef.current = value;
      updateEditorHeight(editor);

      // replaceChildren drops the DOM selection. Without a caret inside the
      // field, WKWebView ignores Ctrl/Cmd+V after a send.
      if (focused && wrote) {
        setCaretOffset(editor, Math.min(pendingCaretOffset ?? value.length, value.length));
        pendingCaretOffsetRef.current = null;
      }
    }, [editorVisible, value, mentionReferences, agents, chats, disabled, skills, mcpTools]);

    // Escape stops the current turn, matching Codex's graphical composer.
    // Cmd/Ctrl+. remains as a compatibility alias. Bound at the window level
    // so users can stop without the editor being focused.
    // Confined to the `isStreaming` window so it never fights with other
    // app-level shortcuts when the chat is idle.
    useEffect(() => {
      if (!isStreaming || !onCancel) return;
      const onKey = (event: globalThis.KeyboardEvent) => {
        const isStopAlias = (event.metaKey || event.ctrlKey) && event.key === '.';
        const isEscape = event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey;
        if (isEscape && document.querySelector('[data-testid="approval-composer"]')) {
          return;
        }
        if (!event.defaultPrevented && (isStopAlias || isEscape)) {
          event.preventDefault();
          onCancel();
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [isStreaming, onCancel]);

    // 快捷键提示是工具栏里优先级最低的元素：空间不够时第一个隐藏（先于
    // 左侧选择器截断）。容器查询只看输入盒宽度、看不到左侧内容（模型 id
    // 长度可变）的实际占用，所以直接测量：左组自然宽度 + 提示 + 发送键
    // 放不下就收起提示。测量时临时取消左组 flex 收缩并强制显示提示，
    // 拿到的都是不依赖当前收起状态的自然宽度——结果稳定，不会来回闪烁。
    useLayoutEffect(() => {
      const row = toolbarRowRef.current;
      const left = toolbarLeftRef.current;
      if (!row || !left) return;

      const check = () => {
        if (row.clientWidth === 0) return; // 无布局环境（happy-dom）不干预
        const hint = hintRef.current;
        const rightControls = toolbarControlsRightRef.current;
        const send = sendButtonRef.current;
        const prevShrink = left.style.flexShrink;
        const prevRightShrink = rightControls?.style.flexShrink ?? '';
        left.style.flexShrink = '0';
        if (rightControls) rightControls.style.flexShrink = '0';
        const prevHintDisplay = hint?.style.display ?? '';
        if (hint) hint.style.display = 'block';
        const needed =
          left.getBoundingClientRect().width +
          (hint?.getBoundingClientRect().width ?? 0) +
          (rightControls?.getBoundingClientRect().width ?? 0) +
          (send?.getBoundingClientRect().width ?? 0) +
          24; // 左右组间距 + 右侧组内间距
        left.style.flexShrink = prevShrink;
        if (rightControls) rightControls.style.flexShrink = prevRightShrink;
        if (hint) hint.style.display = prevHintDisplay;
        const available = row.clientWidth - 16; // px-2 两侧
        const suppress = needed > available + 1;
        setHintsSuppressed((prev) => (prev === suppress ? prev : suppress));
      };

      check();
      const resizeObs = new ResizeObserver(check);
      resizeObs.observe(row);
      // 左组内容变化（切换模型/沙箱档、设置齿轮挂载）不改变行宽，
      // ResizeObserver 观察不到，用 MutationObserver 兜底重新测量。
      const mutationObs = new MutationObserver(check);
      mutationObs.observe(left, { childList: true, subtree: true, characterData: true });
      return () => {
        resizeObs.disconnect();
        mutationObs.disconnect();
      };
      // isStreaming 切换提示文案（kbd 标签不同、宽度不同），需要重测。
    }, [editorVisible, isStreaming]);

    const trimmed = value.trim();
    const canSend = (trimmed.length > 0 || actualFiles.length > 0) && !disabled && !isStreaming;

    const allowFileAttach = hostToolCapability('local-fs');

    const handleDragOver = (event: React.DragEvent) => {
      event.preventDefault();
      if (!allowFileAttach) return;
      if (event.dataTransfer.types.includes('Files') && !disabled) {
        setIsDragging(true);
      }
    };

    const handleDragLeave = (event: React.DragEvent) => {
      event.preventDefault();
      setIsDragging(false);
    };

    // 桌面壳的真实 path 可去重；浏览器 File 没有 path，同名文件可能来自
    // 不同目录，必须全部保留，提交落盘时由宿主生成唯一文件名。
    const addFiles = (incoming: AttachmentFile[]) => {
      const existingPaths = new Set(actualFiles.map((file) => file.path).filter(Boolean));
      const filteredNewFiles = incoming.filter(
        (file) => !file.path || !existingPaths.has(file.path),
      );
      if (filteredNewFiles.length > 0) {
        actualOnFilesChange([...actualFiles, ...filteredNewFiles]);
      }
    };
    const toAttachment = (file: File): AttachmentFile => ({
      name: file.name,
      // Electron 的 File 对象带真实路径；浏览器模式没有路径（提交时读字节）。
      path: (file as { path?: string }).path || '',
      file,
    });
    attachDroppedRef.current = (paths) => {
      if (disabled || !allowFileAttach) return;
      addFiles(paths.map(attachmentFromPath));
    };
    dragHoverRef.current = (hovering) => {
      if (disabled || !allowFileAttach) {
        setIsDragging(false);
        return;
      }
      setIsDragging(hovering);
    };
    hostPasteFilesRef.current = (incoming) => {
      if (disabled || !allowFileAttach) return;
      const now = new Date();
      const next: AttachmentFile[] = [];
      for (const item of incoming) {
        if (item.path) {
          next.push(attachmentFromPath(item.path));
          continue;
        }
        const blob = fileFromHostClipboard(item);
        if (!blob) continue;
        pasteSerialRef.current += 1;
        next.push(toAttachment(namePastedImage(blob, pasteSerialRef.current, now)));
      }
      if (next.length > 0) addFiles(next);
    };

    // 按钮点击 → 触发隐藏的 <input type="file" multiple>，由浏览器/Electron
    // 直接弹出系统文件选择框（不依赖 IPC，避免「点击无反应」）。
    const handlePickFiles = () => {
      if (disabled || !allowFileAttach) return;
      fileInputRef.current?.click();
    };
    const handleFileInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
      const selected = Array.from(event.target.files ?? []);
      // 重置 value，允许再次选择同名文件时仍触发 change。
      event.target.value = '';
      if (selected.length === 0) return;
      addFiles(selected.map(toAttachment));
    };

    const handleDrop = (event: React.DragEvent) => {
      event.preventDefault();
      setIsDragging(false);

      if (disabled || !allowFileAttach) return;

      const droppedFiles = Array.from(event.dataTransfer.files);
      if (droppedFiles.length > 0) {
        addFiles(droppedFiles.map(toAttachment));
      }
    };

    const handleRemoveFile = (indexToRemove: number) => {
      actualOnFilesChange(actualFiles.filter((_, idx) => idx !== indexToRemove));
    };

    /**
     * Compose against the latest draft, not the props snapshot.
     *
     * Two pastes in one React commit both read the same `value`, so the second
     * one rebuilt the pre-first-paste text and collapsed to a no-op: six rapid
     * Cmd+V inserted four copies. `latestValueRef` tracks every accepted edit.
     */
    const applyEdit = (edit: (current: string) => { next: string; caret: number }) => {
      const { next, caret } = edit(latestValueRef.current);
      latestValueRef.current = next;
      pendingCaretOffsetRef.current = caret;
      onChange(next);
      syncMentionQuery(next, caret);
    };

    /**
     * Caret to edit at. The DOM still holds the previous draft until React
     * renders the last edit, so its selection describes text this composer no
     * longer considers current; `pendingCaretOffsetRef` carries that edit's
     * caret instead.
     */
    const editCaret = (editor: HTMLDivElement): { start: number; end: number } => {
      if (getEditableText(editor) === latestValueRef.current) {
        return getSelectionOffsets(editor);
      }
      const caret = pendingCaretOffsetRef.current ?? latestValueRef.current.length;
      return { start: caret, end: caret };
    };

    const flushPendingInputSync = () => {
      if (inputSyncTimerRef.current === null) return;
      cancelPendingInputSync();
      if (!isComposingRef.current) {
        editorRef.current?.removeAttribute('data-composing');
        syncFromEditor();
      }
    };

    const replaceSelection = (insertText: string) => {
      const editor = editorRef.current;
      if (!editor) return;
      flushPendingInputSync();
      const { start, end } = editCaret(editor);
      applyEdit((current) => ({
        next: `${current.slice(0, start)}${insertText}${current.slice(end)}`,
        caret: start + insertText.length,
      }));
    };

    const replaceRange = (start: number, end: number, insertText: string) => {
      applyEdit((current) => ({
        next: `${current.slice(0, start)}${insertText}${current.slice(end)}`,
        caret: start + insertText.length,
      }));
    };

    const removeMentionToken = (start: number, end: number, ref?: MentionReference) => {
      let removeEnd = end;
      if (value[removeEnd] === ' ') removeEnd += 1;
      replaceRange(start, removeEnd, '');
      if (ref) {
        const nextReferences = mentionReferences.filter(
          (item) => !(item.type === ref.type && item.id === ref.id),
        );
        setMentionReferences(nextReferences);
        onMentionReferencesChange?.(nextReferences);
      }
    };

    const handleEditorPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
      swallowPostCompositionEnterRef.current = false;
      if (event.button !== 0) return;
      const editor = editorRef.current;
      if (!editor) return;
      const offset = offsetFromPoint(editor, event.clientX, event.clientY);
      if (offset == null) return;
      const ranges = getMentionRanges(value, mentionReferences);
      const matched = ranges.find((range) => range.start <= offset && offset < range.end);
      if (!matched) return;
      event.preventDefault();
      removeMentionToken(matched.start, matched.end, matched.ref);
    };

    const handleSelectMention = (suggestion: MentionSuggestion) => {
      if (!mentionQuery) return;
      const token = `@${suggestion.label} `;
      replaceRange(mentionQuery.start, mentionQuery.end, token);
      setMentionReferences((prev) => {
        const withoutDuplicate = prev.filter(
          (item) => !(item.type === suggestion.type && item.id === suggestion.id),
        );
        return [
          ...withoutDuplicate,
          {
            type: suggestion.type,
            id: suggestion.id,
            label: suggestion.label,
          },
        ];
      });
      setMentionQuery(null);
    };

    const cancelPendingInputSync = () => {
      inputSyncGenRef.current += 1;
      if (inputSyncTimerRef.current !== null) {
        clearTimeout(inputSyncTimerRef.current);
        inputSyncTimerRef.current = null;
      }
    };

    const markComposing = () => {
      isComposingRef.current = true;
      enterPressedDuringCompositionRef.current = false;
      swallowPostCompositionEnterRef.current = false;
      cancelPendingInputSync();
      editorRef.current?.setAttribute('data-composing', 'true');
    };

    const syncFromEditor = () => {
      const editor = editorRef.current;
      if (!editor) return;
      const { end } = getSelectionOffsets(editor);
      const nextValue = getEditableText(editor);
      lastPushedValueRef.current = nextValue;
      latestValueRef.current = nextValue;
      // The browser already rendered this text. Rewrite the DOM only when a
      // typed token must become a mention chip; any other rewrite detaches the
      // input method from the text node.
      const mentionCount = parseMentionSegments(
        nextValue,
        mentionReferences,
        agents,
        chats,
        skills,
        mcpTools,
      ).filter((segment) => segment.type === 'mention').length;
      if (mentionCount !== editor.querySelectorAll('[data-mention-chip]').length) {
        pendingCaretOffsetRef.current = end;
      }
      onChange(nextValue);
      syncMentionQuery(nextValue, end);
    };

    const handleInput = (event: FormEvent<HTMLDivElement>) => {
      if (
        isComposingRef.current ||
        Boolean((event.nativeEvent as { isComposing?: boolean }).isComposing)
      ) {
        return;
      }
      // Defer past this task so a late `compositionstart` (first Pinyin letter
      // on Chromium) can cancel the sync. Immediate onChange mounts the
      // highlight mirror and kills the IME session.
      const gen = ++inputSyncGenRef.current;
      if (inputSyncTimerRef.current !== null) {
        clearTimeout(inputSyncTimerRef.current);
      }
      inputSyncTimerRef.current = setTimeout(() => {
        inputSyncTimerRef.current = null;
        if (gen !== inputSyncGenRef.current) return;
        if (isComposingRef.current) return;
        editorRef.current?.removeAttribute('data-composing');
        syncFromEditor();
      }, 0);
    };

    adoptPastedTextRef.current = replaceSelection;

    const handleBeforeInput = (event: FormEvent<HTMLDivElement>) => {
      const native = event.nativeEvent as unknown as InputEvent;
      if (
        native.inputType === 'insertCompositionText' ||
        native.inputType === 'insertFromComposition' ||
        native.isComposing
      ) {
        markComposing();
      }
    };

    const handleCompositionStart = () => {
      markComposing();
    };

    const handleCompositionEnd = () => {
      isComposingRef.current = false;
      compositionEndAtRef.current = Date.now();
      swallowPostCompositionEnterRef.current = !enterPressedDuringCompositionRef.current;
      enterPressedDuringCompositionRef.current = false;
      editorRef.current?.removeAttribute('data-composing');
      syncFromEditor();
      // Safari can flush the committed glyphs after compositionend.
      const editor = editorRef.current;
      requestAnimationFrame(() => {
        if (editor === editorRef.current && !isComposingRef.current) syncFromEditor();
      });
    };

    const handleEditorFocus = () => {
      const editor = editorRef.current;
      if (!editor || !isEditorDomEmpty(editor)) return;
      const hasTextNode = Array.from(editor.childNodes).some(
        (node) => node.nodeType === Node.TEXT_NODE,
      );
      if (!hasTextNode) writeEditorValue(editor, '');
      placeCaretInEmptyEditor(editor);
    };

    useLayoutEffect(() => {
      const editor = editorRef.current;
      if (!editor) return;
      const onCompositionStart = markComposing;
      const onHostPaste = (event: Event) => {
        const text = (event as CustomEvent<string>).detail;
        if (typeof text !== 'string' || !text) return;
        event.preventDefault();
        adoptPastedTextRef.current(text);
      };
      const onHostPasteFiles = (event: Event) => {
        const files = (event as CustomEvent<HostClipboardFile[]>).detail;
        if (!Array.isArray(files) || files.length === 0) return;
        event.preventDefault();
        hostPasteFilesRef.current(files);
      };
      editor.addEventListener('compositionstart', onCompositionStart, true);
      editor.addEventListener('hostpaste', onHostPaste);
      editor.addEventListener('hostpastefiles', onHostPasteFiles);
      // Register last because the host may immediately deliver a queued paste.
      setComposerPasteTarget(editor);
      return () => {
        cancelPendingInputSync();
        isComposingRef.current = false;
        enterPressedDuringCompositionRef.current = false;
        swallowPostCompositionEnterRef.current = false;
        compositionEndAtRef.current = 0;
        releaseComposerPasteTarget(editor);
        editor.removeEventListener('compositionstart', onCompositionStart, true);
        editor.removeEventListener('hostpaste', onHostPaste);
        editor.removeEventListener('hostpastefiles', onHostPasteFiles);
      };
    }, [editorVisible]);

    useEffect(() => {
      if (!hostFileDropAvailable()) return undefined;
      return listenHostFileDrop((event) => {
        const box = dropBoxRef.current;
        if (event.type === 'leave' || !box || event.x == null || event.y == null) {
          dragHoverRef.current(false);
          return;
        }
        const hit = dropPointHitsRect(
          { x: event.x, y: event.y },
          box.getBoundingClientRect(),
          window.devicePixelRatio,
        );
        if (event.type === 'drop') {
          dragHoverRef.current(false);
          if (hit) attachDroppedRef.current(event.paths);
          return;
        }
        dragHoverRef.current(hit);
      });
    }, []);

    const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
      // Read before preventDefault. WebKit clears clipboardData once the paste is canceled.
      const data = clipboardOf(event);
      const text = clipboardPlainText(data);
      const pasted = !disabled && allowFileAttach ? clipboardFiles(data) : [];
      if (!text && pasted.length === 0) {
        // WKWebView hands the page an empty clipboard; read the OS pasteboard.
        if (hostClipboardAvailable()) {
          event.preventDefault();
          requestHostPaste(event.currentTarget);
        }
        return;
      }
      event.preventDefault();
      if (pasted.length > 0) {
        const now = new Date();
        addFiles(
          pasted.map((file) => {
            pasteSerialRef.current += 1;
            return toAttachment(namePastedImage(file, pasteSerialRef.current, now));
          }),
        );
      }
      if (text) replaceSelection(text);
    };

    const handleEditorScroll = () => {
      // no-op without mirror overlay
    };

    const handleKeyUp = (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Enter') {
        enterPressedDuringCompositionRef.current = false;
        swallowPostCompositionEnterRef.current = false;
      }
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      // Cmd/Ctrl+V never reaches a paste event when the app menu owns the
      // shortcut, and WKWebView leaves that event's clipboard empty. Read the
      // OS pasteboard instead. Match `code` too: with an IME, `key` may not be "v".
      const pasteShortcut =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        (event.key.toLowerCase() === 'v' || event.key === '\u0016' || event.code === 'KeyV');
      if (hostClipboardAvailable() && pasteShortcut) {
        event.preventDefault();
        requestHostPaste(event.currentTarget);
        return;
      }
      // An open composition session (including Chinese IME English sub-buffers
      // where nativeEvent.isComposing is true) owns the keystroke, including
      // Enter used to confirm raw English or highlighted candidates. WKWebView
      // reports keyCode 229 with isComposing === false on plain Enter, which
      // passes through here and still submits.
      if (isComposingRef.current || event.nativeEvent.isComposing) {
        if (event.key === 'Enter') {
          enterPressedDuringCompositionRef.current = true;
        }
        return;
      }

      if (event.key !== 'Enter') {
        swallowPostCompositionEnterRef.current = false;
      }

      if (event.key === 'Backspace' || event.key === 'Delete') {
        const editor = editorRef.current;
        if (editor) {
          const { start, end } = getSelectionOffsets(editor);
          if (start === end) {
            const ranges = getMentionRanges(value, mentionReferences);
            const targetIdx = event.key === 'Backspace' ? end - 1 : end;
            const matchedRange = ranges.find(
              (r) => r.start <= targetIdx && targetIdx < r.end,
            );
            if (matchedRange) {
              event.preventDefault();
              removeMentionToken(matchedRange.start, matchedRange.end, matchedRange.ref);
              return;
            }
          }
        }
      }
      // Hide the placeholder on the first letter of an empty editor so it
      // does not cover IME marked text. Do this even when `isComposing` is
      // still false (macOS Pinyin first keydown).
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key.length === 1 &&
        !value
      ) {
        editorRef.current?.setAttribute('data-composing', 'true');
      }
      // Treat an Enter that lands right after `compositionend` (same physical
      // keystroke confirming IME text) as "confirm candidate", not "submit/newline".
      if (event.key === 'Enter') {
        const sinceCompositionEnd = Date.now() - compositionEndAtRef.current;
        if (
          (swallowPostCompositionEnterRef.current && sinceCompositionEnd < 300) ||
          sinceCompositionEnd < 50
        ) {
          swallowPostCompositionEnterRef.current = false;
          return;
        }
      }

      if (mentionQuery && mentionSuggestions.length > 0) {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          setSelectedMentionIndex((prev) => (prev + 1) % mentionSuggestions.length);
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          setSelectedMentionIndex(
            (prev) => (prev - 1 + mentionSuggestions.length) % mentionSuggestions.length,
          );
          return;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          handleSelectMention(mentionSuggestions[selectedMentionIndex]);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          setMentionQuery(null);
          return;
        }
      }

      if (showSuggestions && suggestions.length > 0) {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          setSelectedIndex((prev) => (prev + 1) % suggestions.length);
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          setSelectedIndex((prev) => (prev - 1 + suggestions.length) % suggestions.length);
          return;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          handleSelectSuggestion(suggestions[selectedIndex]);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          setSlashQuery(null);
          setShowSuggestions(false);
          return;
        }
      }

      if (
        event.key === 'Tab' &&
        event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        mode &&
        onModeChange &&
        getWebChatModes().length > 1
      ) {
        event.preventDefault();
        onModeChange(mode === 'plan' ? 'agent' : 'plan');
        return;
      }

      // 空闲时 Enter / ⌘/Ctrl+Enter 发送，Shift+Enter 换行。
      // IME 候选确认的 Enter 已被上面的 composition 守卫拦截，不会误发送。
      const isSendCombo =
        event.key === 'Enter' && !event.shiftKey;
      if (isSendCombo) {
        event.preventDefault();
        flushPendingInputSync();
        const submittedText = getEditableText(event.currentTarget).trim();
        // streaming 期间：Enter = follow-up 排队（本轮结束后自动作为下一轮
        // 发出）；⌘/Ctrl+Enter = 轮中插队（注入运行中的回合；注入不了时
        // hook 兜底为 W6-2 排队或新回合直发，消息不会丢）。
        if (isStreaming) {
          if ((event.metaKey || event.ctrlKey) && onSteer && submittedText) {
            void onSteer(submittedText).then((outcome) => {
              // steered / queued / sent 三种结果消息都已落地（注入当前回合 /
              // 进入待发队列 / 作为新回合发出），草稿都可以清；queued 额外
              // 提示用户"不是追加进当前回合"。
              if (outcome === 'queued') {
                showSteerNotice(
                  t(
                    'This turn cannot take an interjection. The message was queued and will be sent when this turn ends.',
                  ),
                );
              }
              onChange('');
            });
            return;
          }
          if (onFollowUp && submittedText) {
            onFollowUp(submittedText);
            onChange('');
          }
          return;
        }
        if (!disabled && (Boolean(submittedText) || actualFiles.length > 0)) {
          void onSubmit();
        }
        return;
      }

      if (event.key === 'Enter') {
        // Shift+Enter — 换行。
        event.preventDefault();
        replaceSelection('\n');
      }
    };

    const handleSendClick = () => {
      if (isStreaming) {
        onCancel?.();
        return;
      }
      if (canSend) {
        void onSubmit();
      }
    };

    const handleSelectAgent = (agent: LocalChatAgent) => {
      setAgentMenuOpen(false);
      if (agent.id === selectedAgent?.id) return;
      void onSelectAgent?.(agent.id);

      // Switching this expert to primary: drop a leftover @mention token so
      // the same persona is not both the bound agent and a mention.
      const isMentioned = mentionReferences.some(
        (ref) => ref.type === 'agent' && ref.id === agent.id,
      );
      if (isMentioned) {
        const escapeRegExp = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const mentionRegex = new RegExp(`@${escapeRegExp(agent.name)}\\s?`, 'g');
        const nextValue = value.replace(mentionRegex, '');
        pendingCaretOffsetRef.current = nextValue.length;
        onChange(nextValue);
        setMentionReferences((prev) =>
          prev.filter((ref) => !(ref.type === 'agent' && ref.id === agent.id)),
        );
      }

      editorRef.current?.focus();
    };

    if (approvalPrompt?.current) {
      return (
        <div className="chat-input-container @container relative px-2.5 pb-2 pt-0.5">
          <ApprovalPromptMenu
            key={approvalPrompt.current.requestId}
            request={approvalPrompt.current}
            pendingCount={approvalPrompt.pendingCount}
            onDecide={approvalPrompt.decide}
          />
        </div>
      );
    }

    if (askUserPrompt?.current) {
      const request = askUserPrompt.current;
      return (
        <div
          className="chat-input-container @container relative px-2.5 pb-2 pt-0.5"
          data-testid="ask-user-composer"
        >
          <AskUserQuestionMenu
            key={request.requestId}
            intro={request.intro}
            questions={request.questions}
            onSubmit={askUserPrompt.answer}
            onAutoContinue={() => askUserPrompt.answer({})}
            source={
              askUserSource
                ? {
                    childId: askUserSource.childId,
                    ...(askUserSource.profile
                      ? { profile: askUserSource.profile }
                      : {}),
                  }
                : undefined
            }
            bottomHint={
              askUserPrompt.pendingCount > 0
                ? t('{count} more question groups to answer', {
                    count: askUserPrompt.pendingCount,
                  })
                : undefined
            }
          />
        </div>
      );
    }

    const effectiveTrailing = toolbarTrailing ?? toolbarExtras;
    const isHeroVariant = layoutVariant === 'hero';
    const isChatVariant = layoutVariant === 'chat';
    const hasMentionedAgents = mentionReferences.some(
      (ref) => ref.type === 'agent' && ref.id !== selectedAgent?.id,
    );
    const isDefaultAgent = Boolean(
      selectedAgent &&
        sortedAgents.length > 0 &&
        selectedAgent.id === sortedAgents[0]?.id,
    );
    const showMetaAgent = isHeroVariant
      ? false
      : isChatVariant
        ? Boolean(selectedAgent && (!isDefaultAgent || hasMentionedAgents))
        : Boolean(selectedAgent);
    const showMetaLeading = !isHeroVariant && !isChatVariant && Boolean(leadingChrome);
    const showMetaRow =
      showMetaLeading || showMetaAgent || Boolean(trailingChrome);
    const showHeroTray =
      isHeroVariant &&
      Boolean(
        leadingChrome ||
          (execPolicy && onExecPolicyChange) ||
          selectedAgent,
      );

    return (
      // @container：底栏元素的显隐/宽度用容器查询（@sm = 384px）而不是
      // 视口断点——侧边栏占宽后，视口够宽但输入框本身可能已经很窄。
      <div
        className="chat-input-container @container relative px-2.5 pb-2.5 pt-1"
        data-selection-scope="chat-composer"
      >
        {showMetaRow && (
          <div
            className="relative mb-1 flex min-w-0 items-end gap-1 pl-0.5"
            data-testid="composer-meta-row"
          >
            {(showMetaLeading || showMetaAgent) && (
              <div className="flex h-6 min-w-0 items-center gap-1">
                {showMetaLeading ? leadingChrome : null}
                {showMetaAgent && selectedAgent && (
                  <AgentSelect
                    refEl={agentMenuRef}
                    agent={selectedAgent}
                    agents={sortedAgents}
                    open={agentMenuOpen}
                    disabled={disabled || isStreaming || !onSelectAgent}
                    onOpenChange={setAgentMenuOpen}
                    onSelect={handleSelectAgent}
                    mentionReferences={mentionReferences}
                  />
                )}
              </div>
            )}
            {trailingChrome && (
              <div className="ml-auto flex items-center min-w-0">
                {trailingChrome}
              </div>
            )}
          </div>
        )}
        {mentionQuery && mentionSuggestions.length > 0 && (
          <div className="absolute bottom-full left-3 z-50 mb-1 max-h-72 w-80 max-w-[calc(100cqw-1.5rem)] overflow-y-auto rounded-agent-md border border-agent-border bg-agent-canvas p-1 shadow-lg">
            <div className="px-2 py-1 text-[0.625rem] font-semibold uppercase tracking-wider text-agent-muted-foreground">
              {t('@ Choose an Agent or past chat')}
            </div>
            {mentionSuggestions.map((item, idx) => (
              <button
                key={`${item.type}-${item.id}`}
                ref={(node) => {
                  mentionOptionRefs.current[idx] = node;
                }}
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => handleSelectMention(item)}
                onMouseEnter={() => setSelectedMentionIndex(idx)}
                className={`flex w-full items-start gap-2 rounded px-2 py-2 text-left transition-colors ${
                  idx === selectedMentionIndex
                    ? 'bg-agent-foreground/10 text-agent-foreground'
                    : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground'
                }`}
              >
                {item.type === 'agent' ? (
                  <span
                    aria-hidden="true"
                    className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[0.5625rem] font-semibold text-white"
                    style={{ backgroundColor: item.color || '#7c3aed' }}
                  >
                    {item.label.trim()[0]?.toUpperCase() ?? 'A'}
                  </span>
                ) : item.type === 'mcp-resource' ? (
                  <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-agent-muted text-agent-muted-foreground">
                    <LuPlug className="h-3 w-3" />
                  </span>
                ) : (
                  <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-agent-muted text-agent-muted-foreground">
                    <LuMessageSquare className="h-3 w-3" />
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-medium">@{item.label}</span>
                    <span className="shrink-0 rounded-full bg-agent-muted px-1.5 py-0.5 text-[0.625rem] text-agent-muted-foreground">
                      {item.type === 'agent'
                        ? 'Agent'
                        : item.type === 'mcp-resource'
                          ? t('Resource')
                          : t('Chat')}
                    </span>
                  </span>
                  {item.description && (
                    <span className="mt-0.5 line-clamp-1 block text-[0.625rem] text-agent-muted-foreground/80">
                      {item.description}
                    </span>
                  )}
                </span>
              </button>
            ))}
          </div>
        )}
        {showSuggestions && suggestions.length > 0 && (
          <div
            className="absolute bottom-full left-3 z-50 mb-1 max-h-48 w-72 max-w-[calc(100cqw-1.5rem)] overflow-y-auto rounded-agent-md border border-agent-border bg-agent-canvas p-1 shadow-lg"
            data-testid="slash-menu"
          >
            {suggestionRows.map((row) =>
              row.type === 'header' ? (
                <div
                  key={`header-${row.label}`}
                  className="px-2 py-1 text-[0.625rem] font-semibold text-agent-muted-foreground uppercase tracking-wider"
                >
                  {row.label}
                </div>
              ) : (
                <button
                  key={`${row.item.kind}-${row.item.insertToken}`}
                  ref={(node) => {
                    skillOptionRefs.current[row.idx] = node;
                  }}
                  type="button"
                  data-testid={`slash-option-${row.item.kind}-${row.item.insertToken}`}
                  onClick={() => handleSelectSuggestion(row.item)}
                  onMouseEnter={() => setSelectedIndex(row.idx)}
                  className={`flex w-full items-start gap-2 rounded px-2 py-1.5 text-left transition-colors ${
                    row.idx === selectedIndex
                      ? 'bg-agent-foreground/5 text-agent-foreground'
                      : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground'
                  }`}
                >
                  {row.item.kind === 'command' ? (
                    row.item.targetMode === 'plan' ? (
                      <LuListChecks className="h-3.5 w-3.5 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    ) : (
                      <LuInfinity className="h-3.5 w-3.5 mt-0.5 shrink-0 text-agent-muted-foreground" />
                    )
                  ) : row.item.kind === 'skill' ? (
                    <LuBlocks className="h-3.5 w-3.5 mt-0.5 shrink-0 text-agent-muted-foreground" />
                  ) : (
                    <LuPlug className="h-3.5 w-3.5 mt-0.5 shrink-0 text-agent-muted-foreground" />
                  )}
                  <div className="min-w-0 flex-1">
                    {row.item.kind === 'command' ? (
                      <>
                        <div className="text-xs font-medium truncate">
                          {row.item.label}
                          <span className="ml-1.5 text-[0.625rem] font-normal text-agent-muted-foreground/70">
                            /{row.item.insertToken}
                          </span>
                        </div>
                        <div className="text-[0.625rem] text-agent-muted-foreground/80 line-clamp-1">
                          {row.item.description}
                        </div>
                      </>
                    ) : row.item.kind === 'skill' ? (
                      <>
                        <div className="text-xs font-medium truncate">
                          {row.item.skill.displayName ? (
                            <>
                              {t(row.item.skill.displayName)}
                              <span className="ml-1.5 text-[0.625rem] font-normal text-agent-muted-foreground/70">
                                /{row.item.skill.name}
                              </span>
                            </>
                          ) : (
                            <>/{row.item.skill.name}</>
                          )}
                        </div>
                        {row.item.skill.description && (
                          <div className="text-[0.625rem] text-agent-muted-foreground/80 line-clamp-1">
                            {row.item.skill.description}
                          </div>
                        )}
                      </>
                    ) : row.item.kind === 'mcp-prompt' ? (
                      <>
                        <div className="text-xs font-medium truncate">
                          {row.item.prompt.promptName}
                          <span className="ml-1.5 text-[0.625rem] font-normal text-agent-muted-foreground/70">
                            · {row.item.prompt.serverName}
                          </span>
                        </div>
                        <div className="text-[0.625rem] text-agent-muted-foreground/60 truncate">
                          /{row.item.prompt.token}
                        </div>
                        {row.item.prompt.description && (
                          <div className="text-[0.625rem] text-agent-muted-foreground/80 line-clamp-1">
                            {row.item.prompt.description}
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <div className="text-xs font-medium truncate">
                          {row.item.mcp.toolName}
                          <span className="ml-1.5 text-[0.625rem] font-normal text-agent-muted-foreground/70">
                            · {row.item.mcp.serverName}
                          </span>
                        </div>
                        <div className="text-[0.625rem] text-agent-muted-foreground/60 truncate">
                          /{row.item.mcp.token}
                        </div>
                        {row.item.mcp.description && (
                          <div className="text-[0.625rem] text-agent-muted-foreground/80 line-clamp-1">
                            {row.item.mcp.description}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </button>
              )
            )}
          </div>
        )}
        <div
          className={
            isHeroVariant
              ? 'rounded-2xl border border-agent-border/50 bg-agent-muted/45 p-1 pb-1.5'
              : undefined
          }
        >
        <div
          ref={dropBoxRef}
          className={`chat-input-box flex flex-col ${
            isHeroVariant ? 'rounded-xl shadow-2xs' : 'rounded-agent-lg shadow-sm'
          } border bg-agent-canvas transition-all duration-200 ${
            isDragging
              ? 'border-blue-500 ring-2 ring-blue-500/20'
              : mode === 'plan'
                ? 'border-amber-400/70 ring-1 ring-amber-400/20'
                : 'border-agent-border/85'
          }`}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {pendingFollowUps.length > 0 && (
            <div className="flex flex-col gap-1 border-b border-agent-border bg-agent-muted/30 px-2.5 py-1.5">
              <div className="text-[0.6875rem] font-medium text-agent-muted-foreground">
                {t(
                  'Queued ({count}) · Sent when this turn ends · Restored to the input box if stopped',
                  { count: pendingFollowUps.length },
                )}
              </div>
              {pendingFollowUps.map((text, i) => (
                <div
                  key={`${i}-${text.slice(0, 12)}`}
                  className="group flex items-center gap-2 rounded-agent-md bg-agent-canvas px-2 py-1 text-xs text-agent-foreground"
                >
                  <span className="min-w-0 flex-1 truncate">{text}</span>
                  {onRemoveFollowUp && (
                    <button
                      type="button"
                      aria-label={t('Withdraw queued message {index}', { index: i + 1 })}
                      onClick={() => onRemoveFollowUp(i)}
                      className="shrink-0 text-agent-muted-foreground opacity-0 transition-opacity hover:text-agent-destructive group-hover:opacity-100"
                    >
                      ✕
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {steerNotice && (
            <div
              role="status"
              className="border-b border-agent-border bg-agent-muted/20 px-2.5 py-1 text-[0.6875rem] text-agent-muted-foreground"
            >
              {steerNotice}
            </div>
          )}
          <div className="chat-input-surface relative overflow-hidden">
            <div
              className="chat-input-placeholder pointer-events-none absolute inset-x-0 top-0 truncate px-2.5 pt-2 text-xs text-agent-muted-foreground"
              style={{ visibility: value ? 'hidden' : undefined }}
            >
              {placeholder}
            </div>
            <div
              ref={editorRef}
              contentEditable={!disabled}
              suppressContentEditableWarning
              role="textbox"
              aria-multiline="true"
              aria-disabled={disabled}
              data-testid="chat-composer"
              spellCheck={false}
              onFocus={handleEditorFocus}
              onPointerDown={handleEditorPointerDown}
              onInput={handleInput}
              onBeforeInput={handleBeforeInput}
              onPaste={handlePaste}
              onKeyDown={handleKeyDown}
              onKeyUp={handleKeyUp}
              onCompositionStart={handleCompositionStart}
              onCompositionEnd={handleCompositionEnd}
              onScroll={handleEditorScroll}
              className="chat-input-editor relative z-10 block w-full overflow-y-auto whitespace-pre-wrap break-words border-0 bg-transparent px-2.5 pt-2 text-xs text-agent-foreground caret-agent-foreground outline-none selection:bg-agent-foreground/20"
              style={{
                minHeight: MIN_HEIGHT_PX,
                maxHeight: MAX_HEIGHT_PX,
              }}
            />
          </div>
          {actualFiles.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-2.5 pb-1.5 pt-0.5">
              {actualFiles.map((file, idx) => (
                <AttachmentChip
                  key={`${file.path || file.name}-${idx}`}
                  file={file}
                  onRemove={() => handleRemoveFile(idx)}
                />
              ))}
            </div>
          )}
          <div
            ref={toolbarRowRef}
            className="select-none flex items-center justify-between gap-1.5 px-2 py-1.5 text-[0.75rem] leading-[1.45] @max-[280px]:flex-wrap"
          >
            {/* Left cluster: shrink-0 prevents visual overflow onto right-side Plan toggle in narrow columns. */}
            <div ref={toolbarLeftRef} className="flex shrink-0 items-center gap-1">
              {allowFileAttach && (
                <>
                  <button
                    type="button"
                    onClick={handlePickFiles}
                    disabled={disabled || isStreaming}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-agent-muted-foreground transition-colors hover:bg-agent-foreground/8 hover:text-agent-foreground disabled:cursor-not-allowed disabled:opacity-50"
                    title={t('Upload files, or paste images into the input box')}
                    aria-label={t('Upload files')}
                    data-testid="chat-attach"
                  >
                    <LuPlus className="h-4 w-4" />
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    aria-hidden="true"
                    tabIndex={-1}
                    onChange={handleFileInputChange}
                  />
                </>
              )}
              {!isHeroVariant && execPolicy && onExecPolicyChange && (
                <ExecPolicyPicker
                  policy={execPolicy}
                  disabled={disabled}
                  onChange={onExecPolicyChange}
                  compactOnNarrow
                />
              )}
              {isChatVariant && leadingChrome ? leadingChrome : null}
            </div>

            {/* Right cluster: streaming shortcuts + Plan switch + ModelPicker/ContextRing + Send. */}
            <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
              {isStreaming && (
                <div
                  ref={hintRef}
                  className={`${hintsSuppressed ? 'hidden' : 'block'} shrink-0 text-[0.6875rem] text-agent-muted-foreground/80`}
                >
                  {onFollowUp && (
                    <span className="ml-1.5">
                      <kbd className="rounded border border-agent-border bg-agent-muted px-1 font-sans text-[0.625rem]">
                        Enter
                      </kbd>
                      <span className="ml-1">{t('Queue')}</span>
                    </span>
                  )}
                  {onSteer && (
                    <span className="ml-1.5">
                      <kbd className="rounded border border-agent-border bg-agent-muted px-1 font-sans text-[0.625rem]">
                        {MOD_KEY_LABEL}
                      </kbd>
                      <span className="mx-0.5">+</span>
                      <kbd className="rounded border border-agent-border bg-agent-muted px-1 font-sans text-[0.625rem]">
                        Enter
                      </kbd>
                      <span className="ml-1">{t('Interject')}</span>
                    </span>
                  )}
                  <span className="ml-1.5">
                    <kbd className="rounded border border-agent-border bg-agent-muted px-1 font-sans text-[0.625rem]">
                      Esc
                    </kbd>
                    <span className="ml-1">{t('Stop')}</span>
                  </span>
                </div>
              )}
              <div
                ref={toolbarControlsRightRef}
                className="flex min-w-0 items-center gap-1"
              >
                {mode && onModeChange && getWebChatModes().length > 1 && (
                  <ModePlanToggle
                    mode={mode}
                    disabled={Boolean(disabled)}
                    onChange={onModeChange}
                  />
                )}
                {effectiveTrailing}
              </div>
              <button
                ref={sendButtonRef}
                type="button"
                onClick={handleSendClick}
                disabled={!isStreaming && !canSend}
                className={
                  isStreaming
                    ? 'flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-agent-destructive text-white transition hover:opacity-90'
                    : canSend
                      ? 'flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-agent-foreground text-agent-canvas transition hover:opacity-90'
                      : 'flex h-7 w-7 shrink-0 cursor-not-allowed items-center justify-center rounded-full bg-agent-muted text-agent-muted-foreground'
                }
                title={
                  isStreaming
                    ? pendingFollowUps.length > 0
                      ? t(
                          'Stop generating (Esc) · {count} queued messages will be restored to the input box',
                          { count: pendingFollowUps.length },
                        )
                      : t('Stop generating (Esc)')
                    : t('Send (Enter)')
                }
                aria-label={isStreaming ? t('Stop generating') : t('Send message')}
                data-testid="chat-send"
              >
                {isStreaming ? (
                  <LuSquare className="h-3 w-3 fill-current" />
                ) : (
                  <LuArrowUp className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          </div>
        </div>
        {showHeroTray && (
          <div
            className="flex flex-wrap items-center gap-1.5 px-2 pt-1.5"
            data-testid="composer-hero-tray"
          >
            {leadingChrome}
            {execPolicy && onExecPolicyChange && (
              <ExecPolicyPicker
                policy={execPolicy}
                disabled={disabled}
                onChange={onExecPolicyChange}
              />
            )}
            {selectedAgent && (
              <AgentSelect
                refEl={agentMenuRef}
                agent={selectedAgent}
                agents={sortedAgents}
                open={agentMenuOpen}
                disabled={disabled || isStreaming || !onSelectAgent}
                onOpenChange={setAgentMenuOpen}
                onSelect={handleSelectAgent}
                mentionReferences={mentionReferences}
              />
            )}
          </div>
        )}
        </div>
      </div>
    );
  },
);

function agentInitial(agent: LocalChatAgent): string {
  return agentLabel(agent).trim()[0]?.toUpperCase() ?? 'A';
}

/**
 * ModePlanToggle — single lightweight switch for Plan mode (WorkBuddy / DeepSeek style).
 * Off = default Agent execution mode; On = read-only Plan mode with amber highlight.
 */
function ModePlanToggle({
  mode,
  disabled,
  onChange,
}: {
  mode: ChatMode;
  disabled: boolean;
  onChange: (mode: ChatMode) => void;
}) {
  const isPlan = mode === 'plan';
  return (
    <button
      type="button"
      role="switch"
      aria-checked={isPlan}
      disabled={disabled}
      onClick={() => onChange(isPlan ? 'agent' : 'plan')}
      title={
        isPlan
          ? t('Plan mode is on. Click or press Shift+Tab to return to Agent mode')
          : t('Turn on Plan mode: explore read-only and make a plan first (Shift+Tab)')
      }
      data-testid="mode-plan"
      className={[
        'inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 text-[0.75rem] leading-[1.45] transition-colors disabled:cursor-not-allowed disabled:opacity-70 @max-[420px]:w-6 @max-[420px]:justify-center @max-[420px]:px-0',
        isPlan
          ? 'border-amber-400/55 bg-amber-400/15 font-medium text-amber-700 dark:text-amber-300'
          : 'border-transparent bg-transparent text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
      ].join(' ')}
    >
      <LuListChecks className="h-3.5 w-3.5 shrink-0" />
      <span className="@max-[420px]:sr-only">{t('Plan')}</span>
    </button>
  );
}

/**
 * AgentSelect — compact "你正在和谁说话" indicator in the composer meta row
 * (next to the project badge). Clicking an expert switches the bound / next
 * agent. Extra experts still come from `@` mentions in the input.
 */
function AgentSelect({
  refEl,
  agent,
  agents,
  open,
  disabled,
  onOpenChange,
  onSelect,
  mentionReferences = [],
}: {
  refEl: RefObject<HTMLDivElement>;
  agent: LocalChatAgent;
  agents: LocalChatAgent[];
  open: boolean;
  disabled: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (agent: LocalChatAgent) => void;
  mentionReferences?: MentionReference[];
}) {
  const navigate = useNavigate();
  const mentionedAgentCount = useMemo(() => {
    return mentionReferences.filter((ref) => ref.type === 'agent' && ref.id !== agent.id).length;
  }, [mentionReferences, agent.id]);

  const buttonTitle = useMemo(() => {
    const activeNames = [
      agentLabel(agent),
      ...mentionReferences
        .filter((ref) => ref.type === 'agent' && ref.id !== agent.id)
        .map((ref) => ref.label),
    ].filter(Boolean) as string[];

    return t('Active experts: {names}', { names: activeNames.join(', ') });
  }, [agent, mentionReferences]);

  return (
    <div
      ref={refEl}
      className="relative"
    >
      <button
        type="button"
        onClick={() => onOpenChange(!open)}
        disabled={disabled}
        className="inline-flex h-6 max-w-[140px] items-center gap-1.5 rounded-full px-2 text-[0.6875rem] leading-none text-agent-muted-foreground/85 transition-colors hover:bg-agent-foreground/5 hover:text-agent-foreground disabled:cursor-not-allowed disabled:opacity-70 @sm:max-w-[220px]"
        title={buttonTitle}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="agent-select"
      >
        <span
          aria-hidden="true"
          data-testid="agent-color-dot"
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: agent.color || '#7c3aed' }}
        />
        <span className="truncate font-medium">
          {agentLabel(agent)}
          {mentionedAgentCount > 0 ? ` +${mentionedAgentCount}` : ''}
        </span>
        <LuChevronDown
          className={`h-3 w-3 shrink-0 text-agent-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute bottom-full left-0 z-50 mb-1 max-h-64 w-72 max-w-[calc(100cqw-1.5rem)] overflow-y-auto rounded-agent-md border border-agent-border bg-agent-canvas p-1 shadow-lg"
        >
          <div className="px-2 py-1 text-[0.625rem] font-semibold uppercase tracking-wider text-agent-muted-foreground">
            {t('Choose an expert')}
          </div>
          {agents.map((item) => {
            const description = agentDescription(item);
            const isPrimary = item.id === agent.id;
            const isMentioned = mentionReferences.some(
              (ref) => ref.type === 'agent' && ref.id === item.id,
            );
            return (
              <button
                key={item.id}
                type="button"
                role="menuitemradio"
                aria-checked={isPrimary}
                data-agent-id={item.id}
                data-testid={`agent-option-${item.id}`}
                onClick={() => onSelect(item)}
                className={[
                  'flex w-full items-start gap-2 rounded px-2 py-2 text-left transition-colors',
                  isPrimary
                    ? 'bg-agent-foreground/10 text-agent-foreground'
                    : 'text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground',
                ].join(' ')}
              >
                <AgentDot agent={item} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="block truncate text-xs font-medium">
                      {agentLabel(item)}
                    </span>
                    {isPrimary && (
                      <span className="inline-flex items-center rounded bg-agent-foreground/10 px-1 py-0.5 text-[0.5625rem] font-medium text-agent-foreground">
                        {t('Current')}
                      </span>
                    )}
                    {!isPrimary && isMentioned && (
                      <span className="inline-flex items-center rounded bg-agent-muted px-1 py-0.5 text-[0.5625rem] font-medium text-agent-muted-foreground border border-agent-border">
                        {t('Mentioned')}
                      </span>
                    )}
                  </span>
                  {description && (
                    <span className="mt-0.5 line-clamp-2 block text-[0.625rem] text-agent-muted-foreground/80">
                      {description}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
          {settingsChrome('agents') && (
          <button
            type="button"
            role="menuitem"
            data-testid="agent-manage"
            onClick={() => {
              onOpenChange(false);
              navigate('/settings?section=plugins&tab=agents');
            }}
            className="mt-0.5 flex w-full items-center gap-2 rounded border-t border-agent-border/50 px-2 py-2 text-left text-agent-muted-foreground transition-colors hover:bg-agent-foreground/5 hover:text-agent-foreground"
          >
            <LuBot className="h-3.5 w-3.5 shrink-0" />
            <span className="text-xs font-medium">{t('Manage agents')}</span>
          </button>
          )}
        </div>
      )}
    </div>
  );
}

function AgentDot({ agent }: { agent: LocalChatAgent }) {
  return (
    <span
      aria-hidden="true"
      className="mt-0.5 inline-flex shrink-0 items-center justify-center rounded-full text-[0.5625rem] font-semibold text-white"
      style={{
        width: 14,
        height: 14,
        backgroundColor: agent.color || '#7c3aed',
      }}
    >
      {agentInitial(agent)}
    </span>
  );
}

export default ChatInput;

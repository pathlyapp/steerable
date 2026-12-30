/**
 * W8 ask_user 反向通道：sidecar 内 CoreLoop 的 `ask_user.request` 反向调用
 * 由桌面用户（renderer 问题卡片）应答，返回答案映射。
 *
 * 与审批桥不同，这里 fail-open：无窗口、renderer 抛错、应答畸形都归一为
 * 空 `answers`——模型收到「用户未作答」继续推进，绝不挂起一轮。问题本身
 * 不设桌面侧超时（用户离开多久都可能回来作答，对齐 Claude Code 的阻塞
 * 语义）；sidecar 侧 HostAskUserHandler 自身已对调用异常 fail-open。
 *
 * renderer 经 `ask-user:answer` invoke 回带 requestId 应答。
 */

import { randomUUID } from 'node:crypto';
import type { SidecarReverseHandler } from './types.js';

/** 广播到 renderer 的请示载荷（renderer 原样渲染问题卡片）。 */
export interface AskUserPromptRequest {
  /** 关联 id：renderer 的 `ask-user:answer` 原样回带。 */
  requestId: string;
  intro: string;
  questions: Array<Record<string, unknown>>;
  /** 发起提问的对话。renderer 只在这条会话的输入框展示卡片。 */
  chatId?: string;
}

interface PendingAskUser {
  prompt: AskUserPromptRequest;
  resolve: (result: { answers: Record<string, string | string[]> }) => void;
}

/** One answered ask, kept so the tool row can store the full text. */
export interface ResolvedAsk {
  intro: string;
  questions: Array<Record<string, unknown>>;
  answers: Record<string, string | string[]>;
  unattended?: boolean;
}

export interface AskUserBridgeDeps {
  broadcast: (channel: 'ask-user:request', payload: AskUserPromptRequest) => void;
  /** 是否有能应答的窗口/浏览器连接；没有则立即空答。 */
  hasWindow: () => boolean;
  onLog?: (line: string) => void;
}

export interface AskUserBridge {
  /** 注册为 sidecar 的 `ask_user.request` 反向方法处理器。 */
  handler: SidecarReverseHandler;
  /** 返回仍在等待 renderer 应答的请求，供刷新后的页面恢复提问。 */
  pending: () => AskUserPromptRequest[];
  /** renderer `ask-user:answer` 的入口；返回是否匹配到待应答请求。 */
  answer: (payload: unknown) => { ok: boolean };
  /**
   * The next answered ask for this chat. The tool result that follows only
   * carries a short preview, so the turn stores this instead.
   */
  takeResolved: (chatId: string) => ResolvedAsk | undefined;
  /** Dismisses all pending question prompts belonging to an ended/cancelled chat turn. */
  cancelForChat: (chatId: string) => string[];
}

const EMPTY_REPLY = { answers: {} } as const;

function rememberAsk(
  resolved: Map<string, ResolvedAsk[]>,
  chatId: string | undefined,
  intro: string,
  questions: Array<Record<string, unknown>>,
  answers: Record<string, string | string[]>,
  unattended: boolean,
): void {
  if (questions.length === 0) return;
  const key = chatId ?? '';
  const queue = resolved.get(key) ?? [];
  queue.push({
    intro,
    questions,
    answers,
    ...(unattended ? { unattended: true } : {}),
  });
  resolved.set(key, queue);
}

function shiftAsk(resolved: Map<string, ResolvedAsk[]>, key: string): ResolvedAsk | undefined {
  const queue = resolved.get(key);
  if (!queue || queue.length === 0) return undefined;
  const next = queue.shift();
  if (queue.length === 0) resolved.delete(key);
  return next;
}

/** The tool-row result stored in place of the truncated preview. */
export function storedAskResult(ask: ResolvedAsk): {
  intro: string;
  questions: Array<Record<string, unknown>>;
  answers: Record<string, string | string[]>;
  unattended?: true;
} {
  return {
    intro: ask.intro,
    questions: ask.questions,
    answers: ask.answers,
    ...(ask.unattended ? { unattended: true } : {}),
  };
}

export function createAskUserBridge(deps: AskUserBridgeDeps): AskUserBridge {
  const pending = new Map<string, PendingAskUser>();
  const resolved = new Map<string, ResolvedAsk[]>();

  return {
    handler: (params) => {
      const p = (params ?? {}) as Partial<AskUserPromptRequest>;
      const questions = Array.isArray(p.questions) ? p.questions : [];
      const chatId = typeof p.chatId === 'string' && p.chatId ? p.chatId : undefined;
      const intro = typeof p.intro === 'string' ? p.intro : '';
      if (questions.length === 0) {
        deps.onLog?.('ask_user: malformed request (no questions); answering empty');
        return Promise.resolve({ ...EMPTY_REPLY });
      }
      if (!deps.hasWindow()) {
        deps.onLog?.('ask_user: no renderer window; answering empty');
        rememberAsk(resolved, chatId, intro, questions as Array<Record<string, unknown>>, {}, false);
        return Promise.resolve({ ...EMPTY_REPLY });
      }
      const requestId = randomUUID();
      const prompt: AskUserPromptRequest = {
        requestId,
        intro,
        questions: questions as Array<Record<string, unknown>>,
        ...(chatId ? { chatId } : {}),
      };
      return new Promise((resolve) => {
        pending.set(requestId, { prompt, resolve });
        try {
          deps.broadcast('ask-user:request', prompt);
        } catch (err) {
          pending.delete(requestId);
          deps.onLog?.(`ask_user: broadcast failed: ${String(err)}`);
          rememberAsk(resolved, chatId, intro, prompt.questions, {}, false);
          resolve({ ...EMPTY_REPLY });
        }
      });
    },

    pending: () => Array.from(pending.values(), ({ prompt }) => prompt),

    answer: (payload) => {
      const p = (payload ?? {}) as { requestId?: unknown; answers?: unknown; unattended?: unknown };
      const entry = typeof p.requestId === 'string' ? pending.get(p.requestId) : undefined;
      if (!entry) return { ok: false };
      pending.delete(p.requestId as string);
      const answers =
        p.answers && typeof p.answers === 'object' && !Array.isArray(p.answers)
          ? (p.answers as Record<string, string | string[]>)
          : {};
      rememberAsk(
        resolved,
        entry.prompt.chatId,
        entry.prompt.intro,
        entry.prompt.questions,
        answers,
        p.unattended === true,
      );
      entry.resolve({ answers });
      return { ok: true };
    },

    takeResolved: (chatId) => shiftAsk(resolved, chatId) ?? (chatId ? shiftAsk(resolved, '') : undefined),

    cancelForChat: (chatId) => {
      if (!chatId) return [];
      const cancelledIds: string[] = [];
      const cancelledEntries: PendingAskUser[] = [];
      for (const [reqId, entry] of pending) {
        if (entry.prompt.chatId !== chatId) continue;
        pending.delete(reqId);
        cancelledIds.push(reqId);
        cancelledEntries.push(entry);
      }
      for (const entry of cancelledEntries) {
        entry.resolve({ ...EMPTY_REPLY });
      }
      return cancelledIds;
    },
  };
}

/**
 * 进程内会话输入草稿缓存（按 chatId 或首屏 '__hero__' 键控）。
 *
 * 用于从对话页切往 `/settings`（或切换不同会话）再返回时，无损恢复尚未发送的
 * 输入框文本，不落盘、不污染持久化数据库。上限 50 条按最近写入顺序淘汰。
 */

const MAX_DRAFT_ENTRIES = 50;
const HERO_DRAFT_KEY = '__hero__';

const drafts = new Map<string, string>();

export function resolveChatDraftKey(chatId?: string | null): string {
  const trimmed = chatId?.trim();
  return trimmed ? trimmed : HERO_DRAFT_KEY;
}

export function getChatDraft(chatId?: string | null): string {
  return drafts.get(resolveChatDraftKey(chatId)) ?? '';
}

export function setChatDraft(chatId: string | null | undefined, value: string): void {
  const key = resolveChatDraftKey(chatId);
  if (!value) {
    drafts.delete(key);
    return;
  }
  if (drafts.has(key)) {
    drafts.delete(key);
  } else if (drafts.size >= MAX_DRAFT_ENTRIES) {
    const oldest = drafts.keys().next().value;
    if (oldest !== undefined) drafts.delete(oldest);
  }
  drafts.set(key, value);
}

export function clearChatDraft(chatId?: string | null): void {
  drafts.delete(resolveChatDraftKey(chatId));
}

export function resetChatDraftsForTests(): void {
  drafts.clear();
}

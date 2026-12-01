import { afterEach, describe, expect, it } from 'vitest';
import {
  clearChatDraft,
  getChatDraft,
  resetChatDraftsForTests,
  setChatDraft,
} from './chat-draft-store';

afterEach(() => {
  resetChatDraftsForTests();
});

describe('chat-draft-store', () => {
  it('stores and restores drafts per chatId and separates the hero composer', () => {
    expect(getChatDraft(null)).toBe('');
    expect(getChatDraft('chat-1')).toBe('');

    setChatDraft(null, 'hero draft');
    setChatDraft('chat-1', 'first chat draft');
    setChatDraft('chat-2', 'second chat draft');

    expect(getChatDraft(undefined)).toBe('hero draft');
    expect(getChatDraft('chat-1')).toBe('first chat draft');
    expect(getChatDraft('chat-2')).toBe('second chat draft');

    clearChatDraft('chat-1');
    expect(getChatDraft('chat-1')).toBe('');
    expect(getChatDraft('chat-2')).toBe('second chat draft');
  });

  it('removes empty strings and evicts the oldest entry beyond 50 chats', () => {
    for (let i = 0; i < 55; i += 1) {
      setChatDraft(`chat-${i}`, `draft-${i}`);
    }
    expect(getChatDraft('chat-0')).toBe('');
    expect(getChatDraft('chat-4')).toBe('');
    expect(getChatDraft('chat-5')).toBe('draft-5');
    expect(getChatDraft('chat-54')).toBe('draft-54');

    setChatDraft('chat-54', '');
    expect(getChatDraft('chat-54')).toBe('');
  });
});

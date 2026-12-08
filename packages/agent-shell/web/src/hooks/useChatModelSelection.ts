import { useCallback, useEffect, useState } from 'react';
import { getLlmSettingsDocument, LLM_SETTINGS_CHANGED_EVENT, type LlmSettingsDocument } from '@/lib/local-api';

export interface ChatModelSelection {
  connectionId: string;
  model: string;
}

function storageKey(chatId: string) {
  return `steerable.chatModel.${chatId}`;
}

function effortStorageKey(chatId: string) {
  return `steerable.chatEffort.${chatId}`;
}

function readSelection(chatId?: string): ChatModelSelection | null {
  if (!chatId) return null;
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey(chatId)) ?? 'null');
    return typeof saved?.connectionId === 'string' && typeof saved?.model === 'string'
      ? { connectionId: saved.connectionId, model: saved.model }
      : null;
  } catch {
    return null;
  }
}

function readEffort(chatId?: string): string | null {
  if (!chatId) return null;
  try {
    const saved = sessionStorage.getItem(effortStorageKey(chatId));
    return typeof saved === 'string' && saved.trim() ? saved.trim() : null;
  } catch {
    return null;
  }
}

export function writeChatModelSelection(chatId: string, value: ChatModelSelection | null) {
  try {
    if (value) sessionStorage.setItem(storageKey(chatId), JSON.stringify(value));
    else sessionStorage.removeItem(storageKey(chatId));
  } catch {
    // The current view still keeps its selection if browser storage is unavailable.
  }
}

export function writeChatModelEffort(chatId: string, value: string | null) {
  try {
    if (value) sessionStorage.setItem(effortStorageKey(chatId), value);
    else sessionStorage.removeItem(effortStorageKey(chatId));
  } catch {
    // The current view still keeps its selection if browser storage is unavailable.
  }
}

/** Owns the current chat's override; a successful settings read invalidates removed or disabled connections. */
export function useChatModelSelection(enabled: boolean, chatId?: string) {
  const [selection, setSelection] = useState(() => enabled ? readSelection(chatId) : null);
  const [document, setDocument] = useState<LlmSettingsDocument | null>(null);
  const [effort, setEffortState] = useState<string | null>(() => enabled ? readEffort(chatId) : null);
  const select = useCallback((next: ChatModelSelection | null) => {
    if (chatId) {
      writeChatModelSelection(chatId, next);
      writeChatModelEffort(chatId, null);
    }
    setSelection(next);
    setEffortState(null);
  }, [chatId]);
  const setEffort = useCallback((next: string | null) => {
    if (chatId) writeChatModelEffort(chatId, next);
    setEffortState(next);
  }, [chatId]);

  useEffect(() => {
    setSelection(enabled ? readSelection(chatId) : null);
    setEffortState(enabled ? readEffort(chatId) : null);
  }, [chatId, enabled]);

  useEffect(() => {
    if (!enabled) return;
    let revision = 0;
    async function refresh() {
      const request = ++revision;
      try {
        const next = await getLlmSettingsDocument();
        if (request === revision) setDocument(next);
      } catch {
        // A failed read is not proof that the user's saved connection was removed.
      }
    }
    void refresh();
    window.addEventListener(LLM_SETTINGS_CHANGED_EVENT, refresh);
    window.addEventListener('focus', refresh);
    return () => {
      ++revision;
      window.removeEventListener(LLM_SETTINGS_CHANGED_EVENT, refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [enabled]);

  const stale = selection !== null && document !== null &&
    !document.connections.some(c => c.enabled && c.id === selection.connectionId);
  useEffect(() => {
    if (stale) select(null);
  }, [stale, select]);

  return { document, selection: enabled && !stale ? selection : null, select,
    effort: enabled && !stale ? effort : null, setEffort };
}

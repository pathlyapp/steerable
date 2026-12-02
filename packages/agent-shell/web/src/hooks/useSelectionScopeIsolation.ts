import { useEffect, useRef, type RefObject } from 'react';

export type SelectionScopeId = 'chat-transcript' | 'chat-composer' | 'right-panel';

/**
 * Walk up DOM ancestors, stepping across open ShadowRoot hosts (such as
 * `DocxViewer`) to find the nearest `[data-selection-scope]` container.
 */
export function closestSelectionScope(node: Node | EventTarget | null): HTMLElement | null {
  let cur: Node | null = node instanceof Node ? node : null;
  while (cur) {
    if (cur instanceof HTMLElement && cur.dataset.selectionScope) {
      return cur;
    }
    if (cur.parentNode) {
      cur = cur.parentNode;
    } else if (typeof ShadowRoot !== 'undefined' && cur instanceof ShadowRoot) {
      cur = cur.host;
    } else {
      cur = null;
    }
  }
  return null;
}

function isNativeTextEditorTarget(target: Element | null): boolean {
  if (!target) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    return true;
  }
  if (target instanceof HTMLElement && target.isContentEditable) {
    return true;
  }
  if (target.closest('[contenteditable="true"], .xterm')) {
    return true;
  }
  return false;
}

function findScopeSelectAllTarget(scopeEl: HTMLElement): Node {
  // When a DocxViewer shadow root is visible inside right-panel, select its
  // rendered `.docx-wrapper` document body rather than empty shadow host chrome.
  if (typeof ShadowRoot !== 'undefined') {
    const elements = scopeEl.querySelectorAll('*');
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i] as HTMLElement;
      if (el.shadowRoot && el.offsetParent !== null) {
        const docxWrapper = el.shadowRoot.querySelector('.docx-wrapper');
        if (docxWrapper) return docxWrapper;
      }
    }
  }
  return scopeEl;
}

/**
 * Isolates text selection across `chat-transcript`, `chat-composer`, and
 * `right-panel` so dragging or pressing Cmd/Ctrl+A never bleeds across panes
 * or sweeps shell UI chrome.
 */
export function useSelectionScopeIsolation(rootRef: RefObject<HTMLElement | null>): void {
  const activeScopeRef = useRef<string | null>(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const clearDragLock = () => {
      delete root.dataset.draggingSelectionScope;
    };

    const onPointerDown = (event: PointerEvent) => {
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      const origin = (path[0] ?? event.target) as Node | EventTarget | null;
      const scopeEl = closestSelectionScope(origin);
      const scope = scopeEl?.dataset.selectionScope ?? null;
      activeScopeRef.current = scope;

      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.anchorNode) {
        const existingScope = closestSelectionScope(sel.anchorNode)?.dataset.selectionScope ?? null;
        if (existingScope && existingScope !== scope) {
          sel.removeAllRanges();
        }
      }

      const originEl = origin instanceof Element ? origin : origin instanceof Node ? origin.parentElement : null;
      const isInteractiveControl = Boolean(
        originEl?.closest('button, [role="button"], [role="tab"], [role="switch"], a[href], select, summary'),
      );
      if (scope && event.button === 0 && !isInteractiveControl) {
        root.dataset.draggingSelectionScope = scope;
      } else {
        clearDragLock();
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== 'a') return;

      const activeEl = document.activeElement;
      if (isNativeTextEditorTarget(activeEl)) return;
      if (activeEl?.closest('[role="dialog"]')) return;

      const sel = window.getSelection();
      const selectionScopeEl =
        sel && !sel.isCollapsed && sel.anchorNode ? closestSelectionScope(sel.anchorNode) : null;
      const rememberedScopeEl = activeScopeRef.current
        ? root.querySelector<HTMLElement>(`[data-selection-scope="${activeScopeRef.current}"]`)
        : null;
      const fallbackTranscriptEl = root.querySelector<HTMLElement>(
        '[data-selection-scope="chat-transcript"]',
      );
      const targetScopeEl = selectionScopeEl ?? rememberedScopeEl ?? fallbackTranscriptEl;
      if (!targetScopeEl) return;

      // If target scope is chat-composer, focus its contenteditable editor and select its text.
      if (targetScopeEl.dataset.selectionScope === 'chat-composer') {
        const editor = targetScopeEl.querySelector<HTMLElement>('.chat-input-editor');
        if (editor && sel) {
          event.preventDefault();
          editor.focus();
          const range = document.createRange();
          range.selectNodeContents(editor);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        return;
      }

      if (!sel) return;
      event.preventDefault();
      const contentTarget = findScopeSelectAllTarget(targetScopeEl);
      const range = document.createRange();
      range.selectNodeContents(contentTarget);
      sel.removeAllRanges();
      sel.addRange(range);
    };

    root.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', clearDragLock, true);
    window.addEventListener('pointercancel', clearDragLock, true);
    window.addEventListener('mouseup', clearDragLock, true);
    window.addEventListener('blur', clearDragLock);
    window.addEventListener('keydown', onKeyDown);

    return () => {
      clearDragLock();
      root.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', clearDragLock, true);
      window.removeEventListener('pointercancel', clearDragLock, true);
      window.removeEventListener('mouseup', clearDragLock, true);
      window.removeEventListener('blur', clearDragLock);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [rootRef]);
}

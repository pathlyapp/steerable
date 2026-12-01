/**
 * Product-neutral registry for in-app deliverable preview handlers.
 *
 * Host packs register file matchers and side-panel openers here so
 * `DeliverableCard` can render a first-class `Preview` button without
 * coupling `@steerable/agent-shell-web` to specific document packs.
 */

export interface DeliverablePreviewOpenInput {
  chatId: string | null;
  messageId?: string;
  filePath: string;
}

export interface DeliverablePreviewHandler {
  id: string;
  canPreview: (filePath: string) => boolean;
  openPreview: (input: DeliverablePreviewOpenInput) => void;
}

const handlers = new Map<string, DeliverablePreviewHandler>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function registerDeliverablePreviewer(handler: DeliverablePreviewHandler): () => void {
  handlers.set(handler.id, handler);
  notify();
  return () => {
    if (handlers.get(handler.id) === handler) {
      handlers.delete(handler.id);
      notify();
    }
  };
}

export function findDeliverablePreviewer(filePath: string): DeliverablePreviewHandler | null {
  if (!filePath) return null;
  for (const handler of handlers.values()) {
    if (handler.canPreview(filePath)) return handler;
  }
  return null;
}

export function subscribeDeliverablePreviewers(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function clearDeliverablePreviewersForTests(): void {
  handlers.clear();
  notify();
}

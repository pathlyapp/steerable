import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  getHostBridge,
  type ApprovalDecisionExtras,
  type ApprovalDecisionKind,
  type ApprovalPromptRequest,
} from '@/lib/host-bridge';
import { bindPromptToActiveChat, promptVisibleInChat } from './prompt-chat-scope';

interface ApprovalPromptContextValue {
  queue: ApprovalPromptRequest[];
  decide: (requestId: string, kind: ApprovalDecisionKind, extras?: ApprovalDecisionExtras) => void;
}

interface ApprovalPromptView {
  current: ApprovalPromptRequest | null;
  pendingCount: number;
  decide: (kind: ApprovalDecisionKind, extras?: ApprovalDecisionExtras) => void;
}

const ApprovalPromptContext = createContext<ApprovalPromptContextValue | null>(null);

function normalizeFolderForCompare(raw: string): string {
  const unified = raw.trim().replace(/\\/g, '/');
  if (unified === '/' || /^[a-zA-Z]:\/$/.test(unified)) return unified;
  return unified.replace(/\/+$/, '');
}

function lexicalFolderInside(granted: string, candidate: string): boolean {
  const parent = normalizeFolderForCompare(granted);
  const child = normalizeFolderForCompare(candidate);
  if (!parent || !child) return false;
  if (child === parent) return true;
  const prefix = parent.endsWith('/') ? parent : `${parent}/`;
  return child.startsWith(prefix);
}

function sameCommandPrefix(a?: string[], b?: string[]): boolean {
  if (!a || !b || a.length === 0 || a.length !== b.length) return false;
  return a.every((token, index) => token === b[index]);
}

function siblingCoveredByDecision(
  primary: ApprovalPromptRequest,
  sibling: ApprovalPromptRequest,
  kind: ApprovalDecisionKind,
  extras?: ApprovalDecisionExtras,
): boolean {
  if (sibling.requestId === primary.requestId) return true;
  if (!primary.chatId || sibling.chatId !== primary.chatId) return false;
  if (kind === 'abort') return true;
  if (sibling.checkpoint === 'outward' || sibling.dangerousReason) return false;

  const grantDir = extras?.grantDirectory?.trim();
  if (grantDir) {
    return Boolean(
      sibling.suggestedDirectoryGrant &&
        lexicalFolderInside(grantDir, sibling.suggestedDirectoryGrant),
    );
  }
  if (
    kind === 'allow_for_session' ||
    kind === 'allow_always' ||
    kind === 'deny_for_session' ||
    kind === 'deny_always'
  ) {
    return sibling.category === primary.category;
  }
  if (
    extras?.amendment?.decision === 'allow' &&
    extras.amendment.commandPrefix &&
    sibling.toolName === primary.toolName &&
    sameCommandPrefix(extras.amendment.commandPrefix, sibling.suggestedCommandPrefix)
  ) {
    return true;
  }
  return false;
}

/**
 * Keeps approval prompts alive across chat navigation. Each composer
 * presents only the prompt that belongs to its chat.
 */
export function ApprovalPromptProvider({ children }: { children: ReactNode }) {
  const [queue, setQueue] = useState<ApprovalPromptRequest[]>([]);
  const decidedRequestIds = useRef(new Set<string>());

  const removeResolvedIds = useCallback((ids: readonly string[]) => {
    const valid = ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (valid.length === 0) return;
    for (const id of valid) {
      decidedRequestIds.current.add(id);
    }
    const idSet = new Set(valid);
    setQueue((previous) => {
      const next = previous.filter((item) => !idSet.has(item.requestId));
      return next.length === previous.length ? previous : next;
    });
  }, []);

  useEffect(() => {
    const bridge = getHostBridge();
    if (!bridge?.approval) return;
    let active = true;
    const addRequests = (
      requests: ApprovalPromptRequest[],
      placement: 'append' | 'prepend' = 'append',
    ) => {
      setQueue((previous) => {
        const known = new Set(previous.map(({ requestId }) => requestId));
        const additions = requests
          .filter(
            ({ requestId }) =>
              !known.has(requestId) && !decidedRequestIds.current.has(requestId),
          )
          .map(bindPromptToActiveChat);
        if (additions.length === 0) return previous;
        return placement === 'prepend'
          ? [...additions, ...previous]
          : [...previous, ...additions];
      });
    };
    const unsubscribe = bridge.approval.onRequest((request) => {
      addRequests([request]);
    });
    const unsubscribeResolved = bridge.approval.onResolved?.((payload) => {
      if (Array.isArray(payload?.requestIds)) {
        removeResolvedIds(payload.requestIds);
      }
    });
    void bridge.approval
      .pending()
      .then((requests) => {
        if (active) addRequests(requests, 'prepend');
      })
      .catch((error) => {
        console.error('Failed to restore pending approval requests:', error);
      });
    return () => {
      active = false;
      unsubscribe();
      unsubscribeResolved?.();
    };
  }, [removeResolvedIds]);

  const decide = useCallback((
    requestId: string,
    kind: ApprovalDecisionKind,
    extras?: ApprovalDecisionExtras,
  ) => {
    const bridge = getHostBridge();
    decidedRequestIds.current.add(requestId);
    setQueue((previous) => {
      const primary = previous.find((item) => item.requestId === requestId);
      if (!primary) return previous;
      return previous.filter((item) => {
        if (siblingCoveredByDecision(primary, item, kind, extras)) {
          decidedRequestIds.current.add(item.requestId);
          return false;
        }
        return true;
      });
    });
    void Promise.resolve(
      bridge?.approval?.decide({
        requestId,
        kind,
        ...(extras?.grantDirectory ? { grantDirectory: extras.grantDirectory } : {}),
        ...(extras?.amendment ? { amendment: extras.amendment } : {}),
      }),
    ).then((ack) => {
      if (ack && Array.isArray(ack.resolvedIds) && ack.resolvedIds.length > 0) {
        removeResolvedIds(ack.resolvedIds);
      }
    });
  }, [removeResolvedIds]);

  const value = useMemo(
    () => ({
      queue,
      decide,
    }),
    [decide, queue],
  );

  return (
    <ApprovalPromptContext.Provider value={value}>
      {children}
    </ApprovalPromptContext.Provider>
  );
}

/** Returns the approval prompt for this composer’s chat, if one is waiting. */
export function useApprovalPrompt(chatId?: string | null): ApprovalPromptView | null {
  const context = useContext(ApprovalPromptContext);
  return useMemo(() => {
    if (!context) return null;
    const mine = context.queue.filter((request) => promptVisibleInChat(request, chatId));
    const current = mine[0] ?? null;
    return {
      current,
      pendingCount: Math.max(0, mine.length - 1),
      decide: (kind, extras) => {
        if (!current) return;
        context.decide(current.requestId, kind, extras);
      },
    };
  }, [chatId, context]);
}

/** 返回存在未处理工具权限审批的会话 ID 集合。 */
export function usePendingApprovalChatIds(): Set<string> {
  const context = useContext(ApprovalPromptContext);
  return useMemo(() => {
    if (!context) return new Set();
    const set = new Set<string>();
    for (const request of context.queue) {
      if (request.chatId) set.add(request.chatId);
    }
    return set;
  }, [context?.queue]);
}

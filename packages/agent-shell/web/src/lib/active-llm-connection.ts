/**
 * 当前活跃会话的 LLM 连接选择变更通知。
 *
 * 独立成单文件（不直接放进 `local-api.ts` 供组件硬引用），这样所有
 * `vi.mock('@/lib/local-api')` 的页面/侧栏单测都无需逐个补 mock。
 */

export const ACTIVE_LLM_CONNECTION_CHANGED_EVENT = 'steerable:active-llm-connection-changed';

export function notifyActiveLlmConnection(connectionId: string | null): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<{ connectionId: string | null }>(ACTIVE_LLM_CONNECTION_CHANGED_EVENT, {
      detail: { connectionId },
    }),
  );
}

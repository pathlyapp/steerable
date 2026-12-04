/**
 * 侧栏底部的供应商账户余额。只在当前模型是 DeepSeek 或 Kimi，
 * 且本机已经保存了密钥时出现。数字来自供应商余额接口，不是本地估算。
 *
 * 轮询纪律（23期 R4）：
 * - 窗口不可见（`document.hidden`）时暂停轮询，恢复可见且超过周期后再补拉；
 * - 后端返回 `unsupported` / `missing_key` 后立即停止轮询，直到设置变更或切换连接才重拉；
 * - 跟随当前活跃会话的 `connectionId` 覆盖（未覆盖时查默认连接）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { LuGauge, LuLoaderCircle, LuRefreshCw } from 'react-icons/lu';
import { t } from '@/i18n';
import { hasHostBridge } from '@/lib/host-bridge';
import {
  ACTIVE_LLM_CONNECTION_CHANGED_EVENT,
} from '@/lib/active-llm-connection';
import {
  getLlmAccount,
  LLM_SETTINGS_CHANGED_EVENT,
  type LlmAccount,
} from '@/lib/local-api';

const POLL_MS = 60_000;
const ACTIVE_CONNECTION_EVENT =
  ACTIVE_LLM_CONNECTION_CHANGED_EVENT ?? 'steerable:active-llm-connection-changed';

function formatMoney(amount: string, currency: string | null): string {
  const code = (currency ?? '').toUpperCase();
  if (code === 'CNY') return `¥${amount}`;
  if (code === 'USD') return `$${amount}`;
  return code ? `${code} ${amount}` : amount;
}

function numericMoney(amount: string | null): number | null {
  if (amount === null) return null;
  const value = Number(amount);
  return Number.isFinite(value) ? value : null;
}

function breakdown(account: LlmAccount): string {
  if (account.status !== 'ready') return '';
  const currency = account.currency;
  const total = numericMoney(account.total);
  const granted = numericMoney(account.granted);
  const toppedUp = numericMoney(account.toppedUp);
  const hasGrantedBalance = granted !== null && granted > 0;
  const toppedUpAddsInformation =
    toppedUp !== null && total !== null && Math.abs(toppedUp - total) > 0.000001;
  if (!hasGrantedBalance && !toppedUpAddsInformation) return '';

  const parts: string[] = [];
  if (account.provider === 'deepseek') {
    if (hasGrantedBalance && account.granted) {
      parts.push(t('Granted {amount}', { amount: formatMoney(account.granted, currency) }));
    }
    if (account.toppedUp) {
      parts.push(t('Topped up {amount}', { amount: formatMoney(account.toppedUp, currency) }));
    }
  } else if (account.provider === 'moonshot') {
    if (hasGrantedBalance && account.granted) {
      parts.push(t('Voucher {amount}', { amount: formatMoney(account.granted, currency) }));
    }
    if (account.toppedUp) {
      parts.push(t('Cash {amount}', { amount: formatMoney(account.toppedUp, currency) }));
    }
  }
  return parts.join(' · ');
}

function shouldPollAccount(account: LlmAccount | null): boolean {
  if (!account) return true;
  return account.status !== 'unsupported' && account.status !== 'missing_key';
}

export function SidebarAccount({ connectionId }: { connectionId?: string | null } = {}) {
  const [account, setAccount] = useState<LlmAccount | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [activeConnectionId, setActiveConnectionId] = useState<string | null>(
    connectionId ?? null,
  );
  const requestId = useRef(0);
  const lastFetchedAt = useRef(0);
  const pollEnabledRef = useRef(true);

  const effectiveConnectionId = connectionId !== undefined ? connectionId : activeConnectionId;

  useEffect(() => {
    if (connectionId !== undefined) return;
    const onActiveConnection = (event: Event) => {
      const detail = (event as CustomEvent<{ connectionId?: string | null }>).detail;
      setActiveConnectionId(detail?.connectionId ?? null);
    };
    window.addEventListener(ACTIVE_CONNECTION_EVENT, onActiveConnection);
    return () => window.removeEventListener(ACTIVE_CONNECTION_EVENT, onActiveConnection);
  }, [connectionId]);

  const load = useCallback(
    async (refresh: boolean) => {
      if (!hasHostBridge()) return;
      const id = ++requestId.current;
      setRefreshing(true);
      try {
        const next = effectiveConnectionId
          ? await getLlmAccount(refresh, effectiveConnectionId)
          : await getLlmAccount(refresh);
        if (id === requestId.current) {
          lastFetchedAt.current = Date.now();
          pollEnabledRef.current = shouldPollAccount(next);
          setAccount(next);
        }
      } catch {
        // 本机接口暂时不可达时保留上一次成功的余额。
      } finally {
        if (id === requestId.current) setRefreshing(false);
      }
    },
    [effectiveConnectionId],
  );

  useEffect(() => {
    if (!hasHostBridge()) return;
    pollEnabledRef.current = true;
    void load(false);

    let timer: number | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const startTimer = () => {
      if (timer !== null || document.hidden || !pollEnabledRef.current) return;
      timer = window.setInterval(() => {
        if (document.hidden || !pollEnabledRef.current) {
          stopTimer();
          return;
        }
        void load(false);
      }, POLL_MS);
    };

    startTimer();

    const onVisibility = () => {
      if (document.hidden) {
        stopTimer();
      } else {
        if (pollEnabledRef.current) {
          if (Date.now() - lastFetchedAt.current >= POLL_MS) {
            void load(false);
          }
          startTimer();
        }
      }
    };
    const onFocus = () => {
      if (!document.hidden && pollEnabledRef.current) {
        void load(false);
      }
    };
    const onSettings = () => {
      pollEnabledRef.current = true;
      void load(true).then(() => {
        if (!document.hidden && pollEnabledRef.current) startTimer();
      });
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener(LLM_SETTINGS_CHANGED_EVENT, onSettings);
    return () => {
      stopTimer();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener(LLM_SETTINGS_CHANGED_EVENT, onSettings);
    };
  }, [load]);

  if (!account || (account.status !== 'ready' && account.status !== 'failed')) return null;

  const displayLabel = account.connectionLabel?.trim() || account.label;
  const detail = breakdown(account);
  const availableLabel = account.available === true
    ? t('Available')
    : account.available === false
      ? t('Unavailable')
      : null;
  const tooltip = [
    t('Account balance'),
    account.connectionLabel && account.label && account.connectionLabel !== account.label
      ? account.label
      : null,
    availableLabel,
    detail,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      data-testid="sidebar-account"
      className="mb-0.5 flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs text-agent-muted-foreground"
      aria-label={t('Account balance')}
    >
      <LuGauge className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
      <span className="min-w-0 truncate">{displayLabel}</span>
      {account.status === 'ready' && availableLabel ? (
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${account.available ? 'bg-emerald-500' : 'bg-amber-500'}`}
          title={availableLabel}
          aria-label={availableLabel}
        />
      ) : null}
      <div className="ml-auto flex min-w-0 items-center gap-1">
        {account.status === 'ready' && account.total ? (
          <span
            data-testid="sidebar-account-total"
            title={tooltip}
            className={`shrink-0 font-medium tabular-nums ${
              account.available === false
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-agent-foreground'
            }`}
          >
            {formatMoney(account.total, account.currency)}
          </span>
        ) : (
          <span
            className="truncate text-[0.6875rem] text-agent-muted-foreground"
            title={t('Balance unavailable')}
          >
            {t('Balance unavailable')}
          </span>
        )}
        <button
          type="button"
          data-testid="sidebar-account-refresh"
          title={t('Refresh balance')}
          aria-label={t('Refresh balance')}
          disabled={refreshing}
          onClick={() => void load(true)}
          className="-mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-agent-muted-foreground/70 transition-colors hover:bg-agent-foreground/10 hover:text-agent-foreground disabled:opacity-50"
        >
          {refreshing ? (
            <LuLoaderCircle className="h-3 w-3 animate-spin" />
          ) : (
            <LuRefreshCw className="h-3 w-3" />
          )}
        </button>
      </div>
    </div>
  );
}

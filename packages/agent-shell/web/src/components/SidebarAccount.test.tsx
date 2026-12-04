import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LLM_SETTINGS_CHANGED_EVENT, type LlmAccount } from '@/lib/local-api';

let bridgeOn = true;
const getLlmAccount = vi.fn<(refresh?: boolean, connectionId?: string) => Promise<LlmAccount>>();

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: () => bridgeOn,
}));

vi.mock('@/lib/local-api', () => ({
  LLM_SETTINGS_CHANGED_EVENT: 'steerable:llm-settings-changed',
  ACTIVE_LLM_CONNECTION_CHANGED_EVENT: 'steerable:active-llm-connection-changed',
  getLlmAccount: (refresh?: boolean, connectionId?: string) =>
    connectionId !== undefined ? getLlmAccount(refresh, connectionId) : getLlmAccount(refresh),
}));

const { SidebarAccount } = await import('./SidebarAccount');

const READY: LlmAccount = {
  status: 'ready',
  provider: 'deepseek',
  label: 'DeepSeek',
  available: true,
  currency: 'CNY',
  total: '110.00',
  granted: '10.00',
  toppedUp: '100.00',
};

beforeEach(() => {
  bridgeOn = true;
  getLlmAccount.mockReset();
  getLlmAccount.mockResolvedValue(READY);
});

afterEach(() => {
  cleanup();
});

describe('SidebarAccount', () => {
  it('没有宿主时不查询余额', () => {
    bridgeOn = false;
    render(<SidebarAccount />);
    expect(getLlmAccount).not.toHaveBeenCalled();
    expect(screen.queryByTestId('sidebar-account')).toBeNull();
  });

  it('DeepSeek 余额单行展示总额，并在状态点与悬停提示中携带可用与赠送充值明细', async () => {
    render(<SidebarAccount />);
    const total = await screen.findByTestId('sidebar-account-total');
    expect(total.textContent).toBe('¥110.00');
    expect(screen.getByText('DeepSeek')).toBeTruthy();
    expect(screen.getByLabelText('Available')).toBeTruthy();
    expect(total.getAttribute('title')).toContain('Granted ¥10.00 · Topped up ¥100.00');
    expect(getLlmAccount).toHaveBeenCalledWith(false);
    fireEvent(window, new Event(LLM_SETTINGS_CHANGED_EVENT));
    await waitFor(() => expect(getLlmAccount).toHaveBeenCalledWith(true));
  });

  it('充值余额等于总余额时不重复拼入明细', async () => {
    getLlmAccount.mockResolvedValue({
      ...READY,
      total: '280.81',
      granted: '0.00',
      toppedUp: '280.81',
    });
    render(<SidebarAccount />);
    const total = await screen.findByTestId('sidebar-account-total');
    expect(total.textContent).toBe('¥280.81');
    expect(total.getAttribute('title')).not.toContain('Granted');
  });

  it('Kimi 余额显示总额并在悬停提示中包含代金券和现金', async () => {
    getLlmAccount.mockResolvedValue({
      status: 'ready',
      provider: 'moonshot',
      label: 'Kimi',
      available: true,
      currency: 'CNY',
      total: '49.5',
      granted: '1.5',
      toppedUp: '48',
    });
    render(<SidebarAccount />);
    const total = await screen.findByTestId('sidebar-account-total');
    expect(total.textContent).toBe('¥49.5');
    expect(screen.getByLabelText('Available')).toBeTruthy();
    expect(total.getAttribute('title')).toContain('Voucher ¥1.5 · Cash ¥48');
  });

  it('查不到余额时保留厂商名并允许重试', async () => {
    getLlmAccount.mockResolvedValue({
      status: 'failed',
      provider: 'deepseek',
      label: 'DeepSeek',
      available: null,
      currency: null,
      total: null,
      granted: null,
      toppedUp: null,
    });
    render(<SidebarAccount />);
    expect(await screen.findByText('Balance unavailable')).toBeTruthy();
    fireEvent.click(screen.getByTestId('sidebar-account-refresh'));
    await waitFor(() => expect(getLlmAccount).toHaveBeenCalledWith(true));
  });

  it('不是 DeepSeek 或 Kimi 时不占侧栏底部', async () => {
    getLlmAccount.mockResolvedValue({
      status: 'unsupported',
      provider: null,
      label: '',
      available: null,
      currency: null,
      total: null,
      granted: null,
      toppedUp: null,
    });
    render(<SidebarAccount />);
    await waitFor(() => expect(getLlmAccount).toHaveBeenCalled());
    expect(screen.queryByTestId('sidebar-account')).toBeNull();
  });

  it('unsupported 或后台隐藏时不继续空轮询，并跟随活跃连接切换刷新', async () => {
    vi.useFakeTimers();
    try {
      getLlmAccount.mockResolvedValue({
        status: 'unsupported',
        provider: null,
        label: '',
        available: null,
        currency: null,
        total: null,
        granted: null,
        toppedUp: null,
      });
      render(<SidebarAccount />);
      await vi.advanceTimersByTimeAsync(10);
      expect(getLlmAccount).toHaveBeenCalledTimes(1);

      // 推进 3 个轮询周期，unsupported 不再触发轮询。
      await vi.advanceTimersByTimeAsync(180_000);
      expect(getLlmAccount).toHaveBeenCalledTimes(1);

      // 触发设置保存事件后重新探测一次，若已切到支持余额的服务商则恢复展示。
      getLlmAccount.mockResolvedValue(READY);
      fireEvent(window, new Event(LLM_SETTINGS_CHANGED_EVENT));
      await vi.advanceTimersByTimeAsync(10);
      expect(getLlmAccount).toHaveBeenCalledTimes(2);
      expect(getLlmAccount).toHaveBeenLastCalledWith(true);

      // 切换活跃连接后立即带 connectionId 重新拉取。
      getLlmAccount.mockResolvedValue({
        ...READY,
        connectionId: 'conn_kimi',
        connectionLabel: '备用 DeepSeek',
      });
      fireEvent(
        window,
        new CustomEvent('steerable:active-llm-connection-changed', {
          detail: { connectionId: 'conn_kimi' },
        }),
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(getLlmAccount).toHaveBeenLastCalledWith(false, 'conn_kimi');

      // 切入后台后暂停轮询。
      const callsBeforeHidden = getLlmAccount.mock.calls.length;
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      fireEvent(document, new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(180_000);
      expect(getLlmAccount).toHaveBeenCalledTimes(callsBeforeHidden);

      // 恢复前台且超过周期时补拉一次。
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      fireEvent(document, new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10);
      expect(getLlmAccount).toHaveBeenCalledTimes(callsBeforeHidden + 1);
    } finally {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      vi.useRealTimers();
    }
  });
});

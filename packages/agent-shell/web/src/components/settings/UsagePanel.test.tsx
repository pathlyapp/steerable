import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const requestMock = vi.fn();

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: () => true,
  getHostBridge: () => ({
    localBackend: { request: requestMock },
  }),
}));

const { UsagePanel } = await import('./UsagePanel');

beforeEach(() => {
  requestMock.mockReset();
  requestMock.mockResolvedValue({
    sinceDays: 30,
    byModel: [
      {
        model: 'deepseek-chat',
        provider: 'openai-compat',
        turns: 3,
        promptTokens: 1000,
        completionTokens: 200,
        totalTokens: 1200,
        cachedPromptTokens: 400,
        costUsd: 0.05,
      },
    ],
    byConnection: [
      {
        connectionId: 'c1',
        label: 'Primary DeepSeek',
        provider: 'openai-compat',
        deleted: false,
        turns: 2,
        promptTokens: 800,
        completionTokens: 150,
        totalTokens: 950,
        cachedPromptTokens: 400,
        costUsd: 0.04,
      },
      {
        connectionId: 'c_old',
        label: 'c_old',
        provider: 'anthropic',
        deleted: true,
        turns: 1,
        promptTokens: 150,
        completionTokens: 30,
        totalTokens: 180,
        cachedPromptTokens: 0,
        costUsd: 0.01,
      },
      {
        connectionId: null,
        label: '',
        provider: 'openai-compat',
        deleted: false,
        turns: 1,
        promptTokens: 50,
        completionTokens: 20,
        totalTokens: 70,
        cachedPromptTokens: 0,
        costUsd: null,
      },
    ],
    totals: {
      turns: 3,
      promptTokens: 1000,
      completionTokens: 200,
      totalTokens: 1200,
      cachedPromptTokens: 400,
      costUsd: 0.05,
      partialTurns: 0,
    },
  });
});

afterEach(() => {
  cleanup();
});

describe('UsagePanel', () => {
  it('supports switching between Model and Connection buckets including deleted and legacy rows', async () => {
    render(<UsagePanel />);
    expect(await screen.findByText('deepseek-chat')).toBeTruthy();

    fireEvent.click(screen.getByTestId('usage-group-connection'));
    expect(screen.getByText('Primary DeepSeek')).toBeTruthy();
    expect(screen.getByText('c_old')).toBeTruthy();
    expect(screen.getByText('Deleted')).toBeTruthy();
    expect(screen.getByText('Legacy / Unattributed')).toBeTruthy();
  });
});

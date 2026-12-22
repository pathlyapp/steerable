import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const compactChatMock = vi.fn();
const getChatContextStatusMock = vi.fn();

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: () => true,
}));

vi.mock('@/lib/local-api', () => ({
  compactChat: (...args: unknown[]) => compactChatMock(...args),
  getChatContextStatus: (...args: unknown[]) => getChatContextStatusMock(...args),
}));

import { ContextUsagePill } from './ContextUsagePill';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ContextUsagePill (Phase 10 R3 / P2-02)', () => {
  it('renders token and byte usage, prompt cache hit rate, and invokes compactChat with focus', async () => {
    getChatContextStatusMock.mockResolvedValue({
      chatId: 'chat-1',
      recordId: 'chat-1',
      estimatedTokens: 96_000,
      maxContextTokens: 128_000,
      estimatedBytes: 1_572_864,
      maxRequestBytes: 4_194_304,
      promptTokens: 80_000,
      cachedPromptTokens: 60_000,
      cacheCreationTokens: 0,
      compactionCount: 2,
      compactionEpoch: 1,
    });
    compactChatMock.mockResolvedValue({
      compacted: 6,
      preTokens: 96_000,
      postTokens: 18_000,
      compactionEpoch: 2,
    });

    const onCompacted = vi.fn();
    render(
      <ContextUsagePill
        chatId="chat-1"
        messageCount={8}
        isStreaming={false}
        onCompacted={onCompacted}
      />,
    );

    const pill = await screen.findByTestId('context-usage-pill');
    await waitFor(() => expect(pill.textContent).toContain('96k · 75%'));
    // Elevated pill must stay single-line inside h-6 and never shrink under flex pressure
    expect(pill.className).toContain('whitespace-nowrap');
    expect(pill.className).toContain('shrink-0');
    expect(pill.parentElement?.className).toContain('shrink-0');

    fireEvent.click(pill);
    const popover = await screen.findByTestId('context-usage-popover');
    expect(popover.textContent).toContain('75%');
    expect(popover.textContent).toContain('1.5 MB / 4.0 MB');
    expect(popover.textContent).toContain('Auto-compacted 2 times in this chat');

    const focusInput = screen.getByTestId('compact-focus-input');
    fireEvent.change(focusInput, { target: { value: 'keep SQL schema and port 5432' } });
    fireEvent.click(screen.getByTestId('compact-now-btn'));

    await waitFor(() =>
      expect(compactChatMock).toHaveBeenCalledWith('chat-1', {
        focus: 'keep SQL schema and port 5432',
      }),
    );
    await waitFor(() => expect(onCompacted).toHaveBeenCalledOnce());
    expect((await screen.findByTestId('compact-feedback')).textContent).toContain(
      'Compacted 6 earlier messages.',
    );
  });

  it('never inflates context window usage with multi-round cumulative promptTokens and stays compact at low pressure', async () => {
    getChatContextStatusMock.mockResolvedValue({
      chatId: 'chat-ppt',
      recordId: 'chat-ppt',
      estimatedTokens: 32_000,
      maxContextTokens: 128_000,
      estimatedBytes: 180_000,
      maxRequestBytes: 4_194_304,
      promptTokens: 4_600_000,
      cachedPromptTokens: 28_800,
      cacheCreationTokens: 0,
      compactionCount: 0,
      compactionEpoch: 0,
    });

    render(
      <ContextUsagePill
        chatId="chat-ppt"
        messageCount={4}
        isStreaming={false}
        livePromptTokens={4_600_000}
        liveCachedPromptTokens={28_800}
      />,
    );

    const pill = await screen.findByTestId('context-usage-pill');
    // Low pressure (<50%) hides inline percentage text, keeping ring + accessible label
    expect(pill.textContent?.trim()).toBe('');
    expect(pill.getAttribute('aria-label')).toContain('25%');
    expect(pill.className).toContain('border-transparent');

    fireEvent.click(pill);
    const popover = await screen.findByTestId('context-usage-popover');
    expect(popover.textContent).toContain('32k / 128k (25%)');
    // Cache hit rate uses single-window denominator (28.8k / 32k = 90%), not 28.8k / 4.6M (1%)
    expect(popover.textContent).toContain('90%');
    expect(screen.queryByTestId('context-byte-dominant-hint')).toBeNull();
  });

  it('computes multi-round cumulative cache hit rate against cumulative promptTokens', async () => {
    getChatContextStatusMock.mockResolvedValue({
      chatId: 'chat-multi-round',
      recordId: 'chat-multi-round',
      estimatedTokens: 32_000,
      maxContextTokens: 128_000,
      estimatedBytes: 180_000,
      maxRequestBytes: 4_194_304,
      promptTokens: 4_000_000,
      cachedPromptTokens: 3_200_000,
      cacheCreationTokens: 0,
      compactionCount: 0,
      compactionEpoch: 0,
    });

    render(
      <ContextUsagePill
        chatId="chat-multi-round"
        messageCount={12}
        isStreaming={false}
        livePromptTokens={4_000_000}
        liveCachedPromptTokens={3_200_000}
      />,
    );

    const pill = await screen.findByTestId('context-usage-pill');
    fireEvent.click(pill);
    const popover = await screen.findByTestId('context-usage-popover');
    expect(popover.textContent).toContain('80%');
  });

  it('T-WEB-07 renders byte-dominant attachment/image hint in popover when bytes far exceed token ratio', async () => {
    getChatContextStatusMock.mockResolvedValue({
      chatId: 'chat-img',
      recordId: 'chat-img',
      estimatedTokens: 32_000,
      maxContextTokens: 128_000,
      estimatedBytes: 3_565_158,
      maxRequestBytes: 4_194_304,
      promptTokens: 32_000,
      cachedPromptTokens: 16_000,
      cacheCreationTokens: 0,
      compactionCount: 0,
      compactionEpoch: 0,
    });

    render(
      <ContextUsagePill
        chatId="chat-img"
        messageCount={10}
        isStreaming={false}
      />,
    );

    const pill = await screen.findByTestId('context-usage-pill');
    await waitFor(() => expect(pill.textContent).toContain('3.4 MB · 85%'));

    fireEvent.click(pill);
    const hint = await screen.findByTestId('context-byte-dominant-hint');
    expect(hint.textContent).toBe('Primarily used by embedded images or attachments.');
  });
});

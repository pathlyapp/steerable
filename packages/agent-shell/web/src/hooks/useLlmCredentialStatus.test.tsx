import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmCredentialStatus } from '@/lib/local-api';

const getLlmCredential = vi.fn();

vi.mock('@/lib/local-api', () => ({
  LLM_SETTINGS_CHANGED_EVENT: 'steerable:llm-settings-changed',
  getLlmCredential: () => getLlmCredential(),
}));

const { isLlmCredentialMissing, useLlmCredentialStatus } = await import(
  './useLlmCredentialStatus'
);

const MISSING_DEEPSEEK: LlmCredentialStatus = {
  ok: false,
  source: 'missing',
  envNames: ['DEEPSEEK_API_KEY'],
  provider: 'openai-compat',
  vendorId: 'deepseek',
  model: 'deepseek-flash',
};

const READY_DEEPSEEK: LlmCredentialStatus = {
  ...MISSING_DEEPSEEK,
  ok: true,
  source: 'config',
};

describe('isLlmCredentialMissing', () => {
  it('only flags missing credentials on providers that require a key', () => {
    expect(isLlmCredentialMissing(null)).toBe(false);
    expect(isLlmCredentialMissing(READY_DEEPSEEK)).toBe(false);
    expect(
      isLlmCredentialMissing({
        ...MISSING_DEEPSEEK,
        vendorId: 'custom',
      }),
    ).toBe(false);
    expect(isLlmCredentialMissing(MISSING_DEEPSEEK)).toBe(true);
  });
});

describe('useLlmCredentialStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(cleanup);

  it('does not query the host when disabled', () => {
    const { result } = renderHook(() => useLlmCredentialStatus(false));
    expect(result.current.missing).toBe(false);
    expect(getLlmCredential).not.toHaveBeenCalled();
  });

  it('tracks missing -> ready transitions on settings change events', async () => {
    getLlmCredential.mockResolvedValueOnce(MISSING_DEEPSEEK);
    const { result } = renderHook(() => useLlmCredentialStatus(true));

    await waitFor(() => expect(result.current.missing).toBe(true));

    getLlmCredential.mockResolvedValueOnce(READY_DEEPSEEK);
    await act(async () => {
      window.dispatchEvent(new Event('steerable:llm-settings-changed'));
    });

    await waitFor(() => expect(result.current.missing).toBe(false));
  });

  it('waits for the credential check of the selected connection', async () => {
    let first!: (status: LlmCredentialStatus) => void;
    let second!: (status: LlmCredentialStatus) => void;
    getLlmCredential.mockReturnValueOnce(new Promise<LlmCredentialStatus>((resolve) => { first = resolve; }))
      .mockReturnValueOnce(new Promise<LlmCredentialStatus>((resolve) => { second = resolve; }));
    const { result, rerender } = renderHook(({ id }) => useLlmCredentialStatus(true, id), { initialProps: { id: 'first' } });
    expect(result.current.loading).toBe(true);
    rerender({ id: 'second' });
    await act(async () => first(READY_DEEPSEEK));
    expect(result.current.loading).toBe(true);
    await act(async () => second(MISSING_DEEPSEEK));
    expect(result.current).toMatchObject({ loading: false, missing: true });
  });

  it('falls back to non-blocking state when the probe fails', async () => {
    getLlmCredential.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useLlmCredentialStatus(true));
    await waitFor(() => expect(getLlmCredential).toHaveBeenCalledTimes(1));
    expect(result.current.missing).toBe(false);
  });
});

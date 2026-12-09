import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelCatalogStatusCard } from './ModelCatalogStatusCard';
import type { ModelCatalogStatus } from '@/lib/local-api';

const apiMocks = vi.hoisted(() => ({
  hasHostBridge: vi.fn(() => true),
  getModelCatalogStatus: vi.fn(),
  refreshModelCatalog: vi.fn(),
  updateModelCatalogSettings: vi.fn(),
}));

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: apiMocks.hasHostBridge,
}));

vi.mock('@/lib/local-api', () => ({
  getModelCatalogStatus: apiMocks.getModelCatalogStatus,
  refreshModelCatalog: apiMocks.refreshModelCatalog,
  updateModelCatalogSettings: apiMocks.updateModelCatalogSettings,
}));

function makeStatus(overrides: Partial<ModelCatalogStatus> = {}): ModelCatalogStatus {
  return {
    source: 'bundled',
    generatedAt: '2026-12-09T03:37:13.000Z',
    modelCount: 9887,
    providerCount: 329,
    overrideCount: 0,
    fallbackReason: null,
    autoUpdate: true,
    autoUpdateLockedByEnv: false,
    sourceUrl: 'https://models.dev/api.json',
    customSourceUrl: null,
    ttlHours: 24,
    syncState: 'idle',
    checkedAt: '2026-12-09T11:40:00.000Z',
    updatedAt: null,
    lastAttemptAt: null,
    lastError: null,
    cacheExists: false,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

beforeEach(() => {
  vi.clearAllMocks();
  apiMocks.hasHostBridge.mockReturnValue(true);
});

describe('ModelCatalogStatusCard', () => {
  it('renders bundled status and updates feedback on refresh', async () => {
    apiMocks.getModelCatalogStatus.mockResolvedValue(makeStatus());
    apiMocks.refreshModelCatalog.mockResolvedValue({
      result: { outcome: 'updated', modelCount: 10012 },
      status: makeStatus({ source: 'cache', modelCount: 10012, cacheExists: true }),
    });

    render(<ModelCatalogStatusCard />);
    expect(await screen.findByTestId('llm-catalog-status-card')).toBeTruthy();
    expect(screen.getByText(/Bundled snapshot/)).toBeTruthy();
    expect(screen.getByText(/9887 models/)).toBeTruthy();

    fireEvent.click(screen.getByTestId('llm-catalog-refresh'));
    await waitFor(() => {
      expect(screen.getByTestId('llm-catalog-notice').textContent).toContain('10012');
    });
    expect(screen.getByText(/Synced cache/)).toBeTruthy();
  });

  it('shows not_modified and failed notices cleanly', async () => {
    apiMocks.getModelCatalogStatus.mockResolvedValue(makeStatus({ source: 'cache' }));
    apiMocks.refreshModelCatalog
      .mockResolvedValueOnce({
        result: { outcome: 'not_modified' },
        status: makeStatus({ source: 'cache' }),
      })
      .mockResolvedValueOnce({
        result: { outcome: 'failed', error: 'timeout' },
        status: makeStatus({ source: 'cache', lastError: 'timeout' }),
      });

    render(<ModelCatalogStatusCard />);
    await screen.findByTestId('llm-catalog-status-card');

    fireEvent.click(screen.getByTestId('llm-catalog-refresh'));
    await waitFor(() => {
      expect(screen.getByTestId('llm-catalog-notice').textContent).toContain('up to date');
    });

    fireEvent.click(screen.getByTestId('llm-catalog-refresh'));
    await waitFor(() => {
      expect(screen.getByTestId('llm-catalog-notice').textContent).toContain('failed');
    });
  });

  it('toggles auto-update and validates custom source URL in Advanced section', async () => {
    apiMocks.getModelCatalogStatus.mockResolvedValue(makeStatus());
    apiMocks.updateModelCatalogSettings
      .mockResolvedValueOnce(makeStatus({ autoUpdate: false }))
      .mockResolvedValueOnce(
        makeStatus({
          autoUpdate: false,
          sourceUrl: 'https://mirror.corp.example/models.json',
          customSourceUrl: 'https://mirror.corp.example/models.json',
        }),
      );

    render(<ModelCatalogStatusCard />);
    await screen.findByTestId('llm-catalog-status-card');

    fireEvent.click(screen.getByTestId('llm-catalog-advanced-toggle'));
    const checkbox = screen.getByTestId('llm-catalog-auto-update') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    await waitFor(() => {
      expect(apiMocks.updateModelCatalogSettings).toHaveBeenCalledWith({ autoUpdate: false });
    });

    const urlInput = screen.getByTestId('llm-catalog-source-url');
    fireEvent.change(urlInput, { target: { value: 'file:///etc/passwd' } });
    fireEvent.blur(urlInput);
    expect(screen.getByText(/valid https:\/\//)).toBeTruthy();
    expect(apiMocks.updateModelCatalogSettings).toHaveBeenCalledTimes(1);

    fireEvent.change(urlInput, { target: { value: 'https://mirror.corp.example/models.json' } });
    fireEvent.blur(urlInput);
    await waitFor(() => {
      expect(apiMocks.updateModelCatalogSettings).toHaveBeenCalledWith({
        sourceUrl: 'https://mirror.corp.example/models.json',
      });
    });
  });
});

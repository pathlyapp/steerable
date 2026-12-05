import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const request = vi.fn();
const getLlmCredential = vi.fn();
const activity = new EventTarget();

vi.mock('@/lib/local-api', () => ({
  LLM_SETTINGS_CHANGED_EVENT: 'steerable:llm-settings-changed',
  getLlmCredential: () => getLlmCredential(),
}));

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: () => true,
  getHostBridge: () => ({
    localBackend: { request },
    onChatActivity: (callback: () => void) => {
      activity.addEventListener('activity', callback);
      return () => activity.removeEventListener('activity', callback);
    },
    local: { saveTextFile: vi.fn() },
  }),
}));

const { InsightsConsentBanner, InsightsSettingsPanel } = await import('./InsightsSettingsPanel');

beforeEach(() => {
  getLlmCredential.mockReset().mockResolvedValue({ ok: true, source: 'env' });
  request.mockReset();
  request.mockResolvedValue({
    installId: '550e8400-e29b-41d4-a716-446655440000',
    shareBehavior: false,
    shareConversation: false,
    shareProfile: false,
    profile: { displayName: '', email: '', company: '', note: '' },
    canPrompt: true,
    stats: { events: 2, turns: 1, profile: 0, pending: 3 },
  });
});

afterEach(cleanup);

describe('InsightsConsentBanner', () => {
  it('waits for history and a ready credential before asking to upload', async () => {
    request.mockResolvedValue({ canPrompt: false });
    getLlmCredential.mockResolvedValueOnce({ ok: false, source: 'missing' });
    render(<InsightsConsentBanner />);
    await act(async () => { activity.dispatchEvent(new Event('activity')); });
    expect(screen.queryByTestId('insights-consent-banner')).toBeNull();
    expect(getLlmCredential).not.toHaveBeenCalled();

    request.mockResolvedValue({ canPrompt: true });
    await act(async () => { activity.dispatchEvent(new Event('activity')); });
    expect(getLlmCredential).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('insights-consent-banner')).toBeNull();

    fireEvent(window, new Event('steerable:llm-settings-changed'));
    expect(await screen.findByTestId('insights-consent-banner')).toBeTruthy();
  });

  it('shows the two choices for a workspace with recorded turns and no remaining chats', async () => {
    render(<InsightsConsentBanner />);
    await screen.findByTestId('insights-consent-banner');
    expect(screen.getByText(/automatically upload saved and future usage events, questions and answers with recognized keys and home paths redacted, and profile details you provide/)).toBeTruthy();
    expect(screen.getByTestId('insights-consent-decline').textContent).toBe('Keep local only');
    expect(screen.getByTestId('insights-consent-accept').textContent).toBe('Agree & upload');
  });

  it.each([['Keep local only', false], ['Agree & upload', true]] as const)(
    '%s persists the three choices and dismisses the banner', async (name, upload) => {
      render(<InsightsConsentBanner />);
      fireEvent.click(await screen.findByRole('button', { name }));
      await waitFor(() => expect(screen.queryByTestId('insights-consent-banner')).toBeNull());
      expect(request).toHaveBeenCalledWith({
        method: 'POST',
        path: '/api/v2/local-settings/insights',
        body: { shareBehavior: upload, shareConversation: upload, shareProfile: upload, markPrompted: true },
      });
    },
  );

  it('lets the user retry when their choice could not be saved', async () => {
    render(<InsightsConsentBanner />);
    const decline = await screen.findByRole('button', { name: 'Keep local only' });
    request.mockRejectedValueOnce(new Error('unavailable'));
    fireEvent.click(decline);
    expect(await screen.findByRole('alert')).toBeTruthy();
    fireEvent.click(decline);
    await waitFor(() => expect(screen.queryByTestId('insights-consent-banner')).toBeNull());
  });

  it('does not ask after the user saves their choices in Settings before their first chat', async () => {
    request.mockResolvedValueOnce({ stats: { turns: 0 } });
    request.mockResolvedValueOnce({ canPrompt: false });
    render(<><InsightsConsentBanner /><InsightsSettingsPanel /></>);
    await screen.findByText(/Recorded on this device/);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText(/Saved. Unchecked categories/);
    await act(async () => { activity.dispatchEvent(new Event('activity')); });
    expect(screen.queryByTestId('insights-consent-banner')).toBeNull();
  });

  it('does not open after the prompt has been answered', async () => {
    request.mockResolvedValueOnce({
      installId: '550e8400-e29b-41d4-a716-446655440000',
      shareBehavior: false,
      shareConversation: false,
      shareProfile: false,
      promptedAt: '2026-09-12T00:00:00.000Z',
      profile: { displayName: '', email: '', company: '', note: '' },
    });
    render(<InsightsConsentBanner />);
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'GET', path: '/api/v2/local-settings/insights' }),
      );
    });
    expect(screen.queryByTestId('insights-consent-banner')).toBeNull();
  });
});

describe('InsightsSettingsPanel', () => {
  it('shows separate toggles for behavior, conversation, and profile', async () => {
    render(<InsightsSettingsPanel />);
    expect(await screen.findByText(/Help improve the product \(behavior \/ conversations \/ user info are confirmed separately\)/)).toBeTruthy();
    expect(screen.getAllByText(/Auto-upload/).length).toBe(3);
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    expect(screen.getByText(/Export a file for the developers/)).toBeTruthy();
    expect(screen.getByText(/Upload local records now/)).toBeTruthy();
  });

  it('saves the three flags independently', async () => {
    render(<InsightsSettingsPanel />);
    await screen.findByText(/Recorded on this device/);
    const boxes = screen.getAllByRole('checkbox');
    fireEvent.click(boxes[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'POST',
          path: '/api/v2/local-settings/insights',
          body: expect.objectContaining({
            shareBehavior: true,
            shareConversation: false,
            shareProfile: false,
          }),
        }),
      );
    });
  });
});

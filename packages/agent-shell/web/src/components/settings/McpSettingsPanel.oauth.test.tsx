import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { requestMock } = vi.hoisted(() => ({
  requestMock: vi.fn(),
}));

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: () => true,
  getHostBridge: () => ({
    localBackend: {
      request: requestMock,
    },
    onPackEvent: () => () => {},
  }),
}));

const { McpSettingsPanel } = await import('./McpSettingsPanel');

afterEach(() => {
  cleanup();
  requestMock.mockReset();
});

describe('McpSettingsPanel OAuth 2.1 controls', () => {
  it('displays OAuth status badges and triggers Sign in / Sign out endpoints', async () => {
    let oauthState: 'none' | 'connected' | 'expired' = 'expired';

    requestMock.mockImplementation(async (input: { method: string; path: string }) => {
      if (input.method === 'GET' && input.path === '/api/v2/mcp/servers') {
        return {
          servers: [
            {
              id: 'srv-http-1',
              name: 'Remote Docs',
              transport: 'streamable-http',
              url: 'https://mcp.example.com/mcp',
              enabled: true,
              serverKey: 'remote-docs',
              toolCount: 3,
              resourceCount: 2,
              promptCount: 1,
              toolsPreview: ['search'],
              lastError: null,
              lastFetchedAt: '2026-12-23T09:00:00Z',
              oauth: {
                enabled: true,
                state: oauthState,
                expiresAt: null,
                hasRefreshToken: false,
                scope: 'mcp:read',
                updatedAt: '2026-12-23T09:00:00Z',
              },
            },
          ],
        };
      }
      if (input.method === 'POST' && input.path === '/api/v2/mcp/servers/srv-http-1/oauth/start') {
        oauthState = 'connected';
        return { status: 'authorized' };
      }
      if (input.method === 'DELETE' && input.path === '/api/v2/mcp/servers/srv-http-1/oauth') {
        oauthState = 'none';
        return { success: true };
      }
      return {};
    });

    render(<McpSettingsPanel />);

    await waitFor(() => {
      expect(screen.getByTestId('mcp-oauth-status-expired')).toBeTruthy();
    });
    expect(screen.getByText('2 resources')).toBeTruthy();
    expect(screen.getByText('1 prompts')).toBeTruthy();

    // Click Re-authenticate -> transitions to Connected
    fireEvent.click(screen.getByTestId('mcp-oauth-signin-srv-http-1'));
    await waitFor(() => {
      expect(screen.getByTestId('mcp-oauth-status-connected')).toBeTruthy();
    });

    // Click Sign out -> clears credentials and transitions to Not signed in
    fireEvent.click(screen.getByTestId('mcp-oauth-signout-srv-http-1'));
    await waitFor(() => {
      expect(screen.getByTestId('mcp-oauth-status-none')).toBeTruthy();
    });
  });
});

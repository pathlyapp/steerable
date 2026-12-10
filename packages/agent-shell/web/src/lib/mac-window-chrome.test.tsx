import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const windowMocks = vi.hoisted(() => ({
  fullscreen: false,
  maximized: false,
  minimize: vi.fn(async () => {}),
  toggleMaximize: vi.fn(async () => {
    windowMocks.maximized = !windowMocks.maximized;
  }),
  close: vi.fn(async () => {}),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    isFullscreen: async () => windowMocks.fullscreen,
    isMaximized: async () => windowMocks.maximized,
    minimize: windowMocks.minimize,
    toggleMaximize: windowMocks.toggleMaximize,
    close: windowMocks.close,
  }),
}));

vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async () => () => {},
  }),
}));

import { ChatHeader } from '@/components/ChatHeader';
import { DockPanelHeader } from '@/components/DockPanelHeader';
import { SettingsSidebar } from '@/components/settings/SettingsSidebar';
import { AgentLayout } from '@/layouts/AgentLayout';
import { RightPanelTabBar } from '@/layouts/RightPanelTabBar';
import { AgentPage } from '@/pages/AgentPage';
import {
  computeDesktopWindowMetrics,
  computeMacWindowMetrics,
  detectTauriTitlebarPlatform,
  isTauriMacDesktop,
  isTauriWindowsDesktop,
  MacCollapsedToolbarProvider,
  MacWindowChromeProvider,
} from './mac-window-chrome';

function clearHostGlobals() {
  delete (window as { steerableHost?: unknown }).steerableHost;
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  delete (window as { __DEEPPATH_BS__?: unknown }).__DEEPPATH_BS__;
}

function installTauriHost(platform: NodeJS.Platform, zoom = 1) {
  let zoomListener: ((payload: { scale: number }) => void) | null = null;
  window.__TAURI_INTERNALS__ = {};
  window.__DEEPPATH_BS__ = {
    platform,
    flavor: 'steer',
    brandName: 'Steer',
  };
  (window as { steerableHost?: unknown }).steerableHost = {
    runtime: 'local',
    platform,
    getZoom: async () => zoom,
    onZoomChanged: (cb: (payload: { scale: number }) => void) => {
      zoomListener = cb;
      return () => {
        zoomListener = null;
      };
    },
    localBackend: {
      request: async ({ path }: { path: string }) => {
        if (path.startsWith('/api/v2/chats')) return { chats: [], nextCursor: null };
        if (path.startsWith('/api/v2/chat-agents')) return { agents: [] };
        if (path.startsWith('/api/v2/projects')) return { projects: [] };
        if (path.startsWith('/api/v2/llm/status')) {
          return { configured: true, activeProvider: 'deepseek', activeModel: 'deepseek-chat' };
        }
        return {};
      },
      startStream: async () => null,
      cancelStream: () => {},
    },
  };
  return {
    emitZoom(scale: number) {
      zoomListener?.({ scale });
    },
  };
}

afterEach(() => {
  cleanup();
  clearHostGlobals();
  windowMocks.fullscreen = false;
  windowMocks.maximized = false;
  windowMocks.minimize.mockClear();
  windowMocks.toggleMaximize.mockClear();
  windowMocks.close.mockClear();
  window.localStorage.clear();
});

describe('mac-window-chrome', () => {
  it('detects macOS and Windows Tauri desktop windows while ignoring browser mocks and Linux', () => {
    clearHostGlobals();
    expect(detectTauriTitlebarPlatform()).toBeNull();
    expect(isTauriMacDesktop()).toBe(false);
    expect(isTauriWindowsDesktop()).toBe(false);

    // Browser dev mock / BS mode without __TAURI_INTERNALS__ stays off.
    (window as { steerableHost?: unknown }).steerableHost = {
      runtime: 'local',
      platform: 'darwin',
    };
    expect(detectTauriTitlebarPlatform()).toBeNull();

    // Linux Tauri desktop stays off.
    installTauriHost('linux');
    expect(detectTauriTitlebarPlatform()).toBeNull();

    // Windows Tauri desktop turns on Windows custom titlebar.
    installTauriHost('win32');
    expect(detectTauriTitlebarPlatform()).toBe('windows');
    expect(isTauriMacDesktop()).toBe(false);
    expect(isTauriWindowsDesktop()).toBe(true);

    // macOS Tauri desktop turns on macOS overlay titlebar.
    installTauriHost('darwin');
    expect(detectTauriTitlebarPlatform()).toBe('macos');
    expect(isTauriMacDesktop()).toBe(true);
    expect(isTauriWindowsDesktop()).toBe(false);
  });

  it('compensates macOS traffic-light and Windows caption metrics for webview zoom and fullscreen', () => {
    expect(computeMacWindowMetrics({ enabled: false, fullscreen: false, zoom: 1 })).toEqual({
      titlebarHeightPx: 0,
      trafficLightClearancePx: 0,
    });
    expect(computeMacWindowMetrics({ enabled: true, fullscreen: false, zoom: 0.8 })).toEqual({
      titlebarHeightPx: 48,
      trafficLightClearancePx: 98,
    });

    expect(
      computeDesktopWindowMetrics({ platform: 'windows', fullscreen: false, zoom: 1 }),
    ).toEqual({
      titlebarHeightPx: 38,
      trafficLightClearancePx: 0,
      windowsCaptionButtonWidthPx: 46,
      windowsCaptionIconSizePx: 10,
      windowsControlsClearancePx: 146,
    });
    expect(
      computeDesktopWindowMetrics({ platform: 'windows', fullscreen: false, zoom: 0.8 }),
    ).toEqual({
      titlebarHeightPx: 48,
      trafficLightClearancePx: 0,
      windowsCaptionButtonWidthPx: 58,
      windowsCaptionIconSizePx: 13,
      windowsControlsClearancePx: 183,
    });
    expect(
      computeDesktopWindowMetrics({ platform: 'windows', fullscreen: true, zoom: 1 }),
    ).toEqual({
      titlebarHeightPx: 38,
      trafficLightClearancePx: 0,
      windowsCaptionButtonWidthPx: 0,
      windowsCaptionIconSizePx: 0,
      windowsControlsClearancePx: 0,
    });
  });

  it('renders WorkBuddy-style two-row sidebar titlebar and inline collapsed controls on macOS desktop', async () => {
    const host = installTauriHost('darwin', 1);

    render(
      <MemoryRouter initialEntries={['/agent']}>
        <Routes>
          <Route element={<AgentLayout />}>
            <Route path="/agent" element={<AgentPage />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.queryByTestId('windows-caption-controls')).toBeNull();
    const sidebarTitlebar = await screen.findByTestId('mac-sidebar-titlebar');
    expect(sidebarTitlebar.getAttribute('data-tauri-drag-region')).toBe('deep');
    expect(sidebarTitlebar.style.paddingLeft).toBe('78px');
    expect(sidebarTitlebar.style.minHeight).toBe('38px');

    const homeTitlebar = screen.getByTestId('mac-home-titlebar');
    expect(homeTitlebar.getAttribute('data-tauri-drag-region')).toBe('deep');
    expect(homeTitlebar.style.paddingRight).toBe('');

    // Zooming out increases CSS px clearance so native traffic lights never overlap UI controls.
    host.emitZoom(0.8);
    await waitFor(() => {
      expect(screen.getByTestId('mac-sidebar-titlebar').style.paddingLeft).toBe('98px');
    });

    // Collapsing the sidebar replaces the 40px vertical rail with inline header controls past traffic lights.
    fireEvent.click(screen.getByRole('button', { name: /Collapse sidebar|收起侧边栏/i }));
    const collapsedToolbar = await screen.findByTestId('mac-collapsed-sidebar-toolbar');
    expect(collapsedToolbar).toBeTruthy();
    expect(screen.getByTestId('mac-home-titlebar').style.paddingLeft).toBe('98px');

    // Entering macOS native fullscreen drops the horizontal traffic-light inset.
    windowMocks.fullscreen = true;
    fireEvent(window, new Event('resize'));
    await waitFor(() => {
      expect(screen.getByTestId('mac-home-titlebar').style.paddingLeft).toBe('');
    });
  });

  it('renders custom Windows caption controls, single-row draggable sidebar, and right clearance on Windows Tauri', async () => {
    const host = installTauriHost('win32', 1);

    render(
      <MemoryRouter initialEntries={['/agent']}>
        <Routes>
          <Route element={<AgentLayout />}>
            <Route path="/agent" element={<AgentPage />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    // Windows has no top-left traffic-light spacer row; logo stays on a single draggable header row.
    expect(screen.queryByTestId('mac-sidebar-titlebar')).toBeNull();
    const collapseBtn = await screen.findByRole('button', {
      name: /Collapse sidebar|收起侧边栏/i,
    });
    const sidebarHeaderRow = collapseBtn.parentElement?.parentElement as HTMLElement;
    expect(sidebarHeaderRow.getAttribute('data-tauri-drag-region')).toBe('deep');
    expect(sidebarHeaderRow.style.minHeight).toBe('38px');

    // Top-right Windows caption controls render and invoke Tauri window commands.
    const controls = screen.getByTestId('windows-caption-controls');
    expect(controls.getAttribute('data-tauri-drag-region')).toBe('false');
    const minBtn = screen.getByTestId('windows-caption-minimize');
    const maxBtn = screen.getByTestId('windows-caption-maximize');
    const closeBtn = screen.getByTestId('windows-caption-close');
    expect(minBtn.style.width).toBe('46px');
    expect(maxBtn.getAttribute('data-maximized')).toBe('false');

    const homeTitlebar = screen.getByTestId('mac-home-titlebar');
    expect(homeTitlebar.style.paddingLeft).toBe('');
    expect(homeTitlebar.style.paddingRight).toBe('146px');

    fireEvent.click(minBtn);
    expect(windowMocks.minimize).toHaveBeenCalledTimes(1);

    fireEvent.click(maxBtn);
    await waitFor(() => {
      expect(windowMocks.toggleMaximize).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('windows-caption-maximize').getAttribute('data-maximized')).toBe(
        'true',
      );
    });

    fireEvent.click(closeBtn);
    expect(windowMocks.close).toHaveBeenCalledTimes(1);

    // Zoom compensation keeps physical DIP button width stable.
    host.emitZoom(0.8);
    await waitFor(() => {
      expect(screen.getByTestId('windows-caption-minimize').style.width).toBe('58px');
      expect(screen.getByTestId('mac-home-titlebar').style.paddingRight).toBe('183px');
    });
  });

  it('keeps standard native chrome untouched on Linux Tauri', async () => {
    installTauriHost('linux');

    render(
      <MemoryRouter initialEntries={['/agent']}>
        <Routes>
          <Route element={<AgentLayout />}>
            <Route path="/agent" element={<AgentPage />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.queryByTestId('mac-sidebar-titlebar')).toBeNull();
    expect(screen.queryByTestId('windows-caption-controls')).toBeNull();
    expect(screen.queryByTestId('mac-home-titlebar')).toBeNull();
  });

  it('moves Windows right caption clearance from ChatHeader to RightPanelTabBar/DockPanelHeader when right dock opens', () => {
    installTauriHost('win32');

    // Right dock closed: ChatHeader touches top-right edge and reserves 146px.
    const { rerender, unmount } = render(
      <MacWindowChromeProvider>
        <MacCollapsedToolbarProvider
          toolbar={<div data-testid="slot-toolbar" />}
          mainColumnTouchesTopRight={true}
          rightDockHasTabBar={false}
        >
          <ChatHeader chat={null} />
          <DockPanelHeader title="Task process" />
        </MacCollapsedToolbarProvider>
      </MacWindowChromeProvider>,
    );

    const header = screen.getByText(/No chat selected|未选择对话/i).closest('header')!;
    expect(header.getAttribute('data-tauri-drag-region')).toBe('deep');
    expect(header.style.paddingLeft).toBe('');
    expect(header.style.paddingRight).toBe('146px');

    const dockHeaderSolo = screen.getByText('Task process').parentElement as HTMLElement;
    expect(dockHeaderSolo.getAttribute('data-tauri-drag-region')).toBe('deep');
    expect(dockHeaderSolo.style.paddingRight).toBe('146px');

    // Right dock open with tab bar: ChatHeader drops right clearance; RightPanelTabBar claims it;
    // DockPanelHeader underneath RightPanelTabBar stays compact without duplicate right clearance.
    rerender(
      <MacWindowChromeProvider>
        <MacCollapsedToolbarProvider
          toolbar={null}
          mainColumnTouchesTopRight={false}
          rightDockHasTabBar={true}
        >
          <ChatHeader chat={null} />
          <RightPanelTabBar
            tabs={[{ id: 'terminal', kind: 'terminal', contentId: 'terminal', title: 'Terminal' }]}
            activeTabId="terminal"
            slots={[]}
            showTerminal={true}
            onActivate={() => {}}
            onClose={() => {}}
            onOpen={() => {}}
            onCollapse={() => {}}
          />
          <DockPanelHeader title="Terminal subheader" />
        </MacCollapsedToolbarProvider>
      </MacWindowChromeProvider>,
    );

    expect(header.style.paddingRight).toBe('');
    const tabBar = screen.getByTestId('right-panel-tabs').parentElement as HTMLElement;
    expect(tabBar.getAttribute('data-tauri-drag-region')).toBe('deep');
    expect(tabBar.style.paddingRight).toBe('146px');

    const subHeader = screen.getByText('Terminal subheader').parentElement as HTMLElement;
    expect(subHeader.getAttribute('data-tauri-drag-region')).toBeNull();
    expect(subHeader.style.paddingRight).toBe('');
    unmount();

    // macOS still reserves left traffic-light clearance on ChatHeader and SettingsSidebar.
    installTauriHost('darwin');
    render(
      <MacWindowChromeProvider>
        <MacCollapsedToolbarProvider toolbar={<div data-testid="mac-slot" />}>
          <ChatHeader chat={null} />
          <SettingsSidebar
            entries={[]}
            activeTabId="general"
            onSelectTab={() => {}}
            onBack={() => {}}
          />
        </MacCollapsedToolbarProvider>
      </MacWindowChromeProvider>,
    );
    const macHeader = screen.getByText(/No chat selected|未选择对话/i).closest('header')!;
    expect(macHeader.style.paddingLeft).toBe('78px');
    expect(macHeader.style.paddingRight).toBe('');
    expect(
      screen.getByTestId('mac-settings-sidebar-titlebar').getAttribute('data-tauri-drag-region'),
    ).toBe('deep');
  });
});

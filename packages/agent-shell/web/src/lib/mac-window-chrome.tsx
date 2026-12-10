import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { t } from '@/i18n';
import { getHostBridge } from './host-bridge';

/**
 * Custom desktop titlebar height in native window points / DIPs (matches
 * `traffic_light_position(16.0, 15.0)` on macOS and standard Win11 caption bar height).
 */
export const MAC_TITLEBAR_HEIGHT_PT = 38;

/**
 * Horizontal clearance in macOS window points from the left edge past the
 * three native traffic-light buttons (`x = 16, 36, 56`, width `14`, plus `8pt` gap).
 */
export const MAC_TRAFFIC_LIGHT_CLEARANCE_PT = 78;

/**
 * Standard Windows 11 caption button width in DIPs (`46pt` per button × 3 = `138pt`),
 * plus `8pt` breathing room (`146pt`) so header buttons never crowd `— □ ✕`.
 */
export const WINDOWS_CAPTION_BUTTON_WIDTH_PT = 46;
export const WINDOWS_CAPTION_CONTROLS_CLEARANCE_PT =
  WINDOWS_CAPTION_BUTTON_WIDTH_PT * 3 + 8;

export type TauriTitlebarPlatform = 'macos' | 'windows' | null;

function resolveHostPlatform(): string | undefined {
  const bridge = getHostBridge();
  return (
    bridge?.platform ??
    (typeof window !== 'undefined' ? window.__DEEPPATH_BS__?.platform : undefined)
  );
}

/**
 * Detects whether the app is running inside a real macOS or Windows Tauri desktop window
 * with custom immersive chrome. Browser BS mode, browser dev/demo mocks, and Linux return `null`.
 */
export function detectTauriTitlebarPlatform(): TauriTitlebarPlatform {
  if (typeof window === 'undefined' || window.__TAURI_INTERNALS__ == null) {
    return null;
  }
  const hostPlatform = resolveHostPlatform();
  if (hostPlatform) {
    if (hostPlatform === 'darwin') return 'macos';
    if (hostPlatform === 'win32') return 'windows';
    return null;
  }
  if (typeof navigator !== 'undefined') {
    const ua = navigator.platform || navigator.userAgent || '';
    if (/mac/i.test(ua)) return 'macos';
    if (/win/i.test(ua)) return 'windows';
  }
  return null;
}

/**
 * True only inside a real macOS Tauri desktop window (`TitleBarStyle::Overlay`).
 */
export function isTauriMacDesktop(): boolean {
  return detectTauriTitlebarPlatform() === 'macos';
}

/**
 * True only inside a real Windows Tauri desktop window (`decorations(false)`).
 */
export function isTauriWindowsDesktop(): boolean {
  return detectTauriTitlebarPlatform() === 'windows';
}

export function computeMacWindowMetrics(input: {
  enabled: boolean;
  fullscreen: boolean;
  zoom: number;
}): {
  titlebarHeightPx: number;
  trafficLightClearancePx: number;
} {
  if (!input.enabled) {
    return { titlebarHeightPx: 0, trafficLightClearancePx: 0 };
  }
  const safeZoom = Number.isFinite(input.zoom) && input.zoom > 0 ? input.zoom : 1;
  return {
    titlebarHeightPx: Math.ceil(MAC_TITLEBAR_HEIGHT_PT / safeZoom),
    trafficLightClearancePx: input.fullscreen
      ? 0
      : Math.ceil(MAC_TRAFFIC_LIGHT_CLEARANCE_PT / safeZoom),
  };
}

export function computeDesktopWindowMetrics(input: {
  platform: TauriTitlebarPlatform;
  fullscreen: boolean;
  zoom: number;
}): {
  titlebarHeightPx: number;
  trafficLightClearancePx: number;
  windowsCaptionButtonWidthPx: number;
  windowsCaptionIconSizePx: number;
  windowsControlsClearancePx: number;
} {
  if (!input.platform) {
    return {
      titlebarHeightPx: 0,
      trafficLightClearancePx: 0,
      windowsCaptionButtonWidthPx: 0,
      windowsCaptionIconSizePx: 0,
      windowsControlsClearancePx: 0,
    };
  }
  const safeZoom = Number.isFinite(input.zoom) && input.zoom > 0 ? input.zoom : 1;
  const titlebarHeightPx = Math.ceil(MAC_TITLEBAR_HEIGHT_PT / safeZoom);
  const trafficLightClearancePx =
    input.platform === 'macos' && !input.fullscreen
      ? Math.ceil(MAC_TRAFFIC_LIGHT_CLEARANCE_PT / safeZoom)
      : 0;
  const showWinControls = input.platform === 'windows' && !input.fullscreen;
  return {
    titlebarHeightPx,
    trafficLightClearancePx,
    windowsCaptionButtonWidthPx: showWinControls
      ? Math.round(WINDOWS_CAPTION_BUTTON_WIDTH_PT / safeZoom)
      : 0,
    windowsCaptionIconSizePx: showWinControls
      ? Math.max(8, Math.round(10 / safeZoom))
      : 0,
    windowsControlsClearancePx: showWinControls
      ? Math.ceil(WINDOWS_CAPTION_CONTROLS_CLEARANCE_PT / safeZoom)
      : 0,
  };
}

interface DesktopWindowStateContextValue {
  platform: TauriTitlebarPlatform;
  customTitlebar: boolean;
  enabled: boolean;
  isWindows: boolean;
  fullscreen: boolean;
  maximized: boolean;
  titlebarHeightPx: number;
  trafficLightClearancePx: number;
  windowsCaptionButtonWidthPx: number;
  windowsCaptionIconSizePx: number;
  windowsControlsClearancePx: number;
  syncMaximized: () => void;
}

interface DesktopLayoutSlotContextValue {
  collapsedToolbar: ReactNode | null;
  /** True when the main/center column touches the window's top-right corner. */
  mainColumnTouchesTopRight: boolean;
  /** True when `RightPanelTabBar` occupies the top row of the right dock. */
  rightDockHasTabBar: boolean;
}

export interface MacWindowChrome {
  platform: TauriTitlebarPlatform;
  /** True when custom immersive titlebar is active (macOS or Windows Tauri desktop). */
  customTitlebar: boolean;
  /** True only when the macOS overlay titlebar (with top-left traffic lights) is active. */
  enabled: boolean;
  /** True only when the Windows undecorated titlebar (with top-right caption controls) is active. */
  isWindows: boolean;
  /** True when the window is in native fullscreen. */
  fullscreen: boolean;
  /** True when the window is maximized (used by Windows restore icon). */
  maximized: boolean;
  /** CSS px height needed for the top titlebar row at the current webview zoom. */
  titlebarHeightPx: number;
  /** CSS px horizontal clearance needed past macOS traffic lights (0 on Windows or fullscreen). */
  trafficLightClearancePx: number;
  /** CSS px width of a single Windows caption button (`46 / zoom`), or 0 when hidden. */
  windowsCaptionButtonWidthPx: number;
  /** CSS px icon size inside Windows caption buttons (`10 / zoom`), or 0 when hidden. */
  windowsCaptionIconSizePx: number;
  /** CSS px horizontal clearance needed past Windows `— □ ✕` controls (0 on macOS or fullscreen). */
  windowsControlsClearancePx: number;
  /** CSS px right clearance for headers in the main/center column (0 when right dock is open). */
  mainHeaderRightClearancePx: number;
  /** CSS px right clearance for headers in the right dock (which always touches the right window edge). */
  rightDockHeaderRightClearancePx: number;
  /** True when `RightPanelTabBar` occupies the top row of the right dock. */
  rightDockHasTabBar: boolean;
  /** Inline quick-action controls rendered in the main header when the sidebar is collapsed. */
  collapsedToolbar: ReactNode | null;
}

const MacWindowChromeContext = createContext<DesktopWindowStateContextValue | null>(null);
const MacCollapsedToolbarContext = createContext<DesktopLayoutSlotContextValue>({
  collapsedToolbar: null,
  mainColumnTouchesTopRight: true,
  rightDockHasTabBar: false,
});

export function MacCollapsedToolbarProvider({
  toolbar,
  mainColumnTouchesTopRight = true,
  rightDockHasTabBar = false,
  children,
}: {
  toolbar: ReactNode | null;
  mainColumnTouchesTopRight?: boolean;
  rightDockHasTabBar?: boolean;
  children: ReactNode;
}) {
  const slotValue = useMemo(
    () => ({
      collapsedToolbar: toolbar,
      mainColumnTouchesTopRight,
      rightDockHasTabBar,
    }),
    [toolbar, mainColumnTouchesTopRight, rightDockHasTabBar],
  );
  return (
    <MacCollapsedToolbarContext.Provider value={slotValue}>
      {children}
    </MacCollapsedToolbarContext.Provider>
  );
}

export function MacWindowChromeProvider({
  children,
}: {
  children: ReactNode;
}) {
  const platform = detectTauriTitlebarPlatform();
  const customTitlebar = platform !== null;
  const enabled = platform === 'macos';
  const isWindows = platform === 'windows';
  const [fullscreen, setFullscreen] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [zoom, setZoom] = useState(1);

  const syncMaximized = useCallback(() => {
    if (!isWindows) return;
    try {
      void getCurrentWindow()
        .isMaximized?.()
        ?.then((value) => {
          setMaximized(Boolean(value));
        })
        .catch(() => {});
    } catch {
      // Ignore stubbed `__TAURI_INTERNALS__` in unit tests without window IPC.
    }
  }, [isWindows]);

  useEffect(() => {
    if (!customTitlebar) {
      setFullscreen(false);
      setMaximized(false);
      setZoom(1);
      return;
    }

    let cancelled = false;

    const syncWindowState = () => {
      try {
        const win = getCurrentWindow();
        void win
          .isFullscreen?.()
          ?.then((value) => {
            if (!cancelled) setFullscreen(Boolean(value));
          })
          .catch(() => {});
        if (isWindows) {
          void win
            .isMaximized?.()
            ?.then((value) => {
              if (!cancelled) setMaximized(Boolean(value));
            })
            .catch(() => {});
        }
      } catch {
        // Ignore stubbed `__TAURI_INTERNALS__` in unit tests without window IPC.
      }
    };

    syncWindowState();
    window.addEventListener('resize', syncWindowState);

    const bridge = getHostBridge();
    if (bridge?.getZoom) {
      void bridge
        .getZoom()
        .then((scale) => {
          if (!cancelled && Number.isFinite(scale) && scale > 0) {
            setZoom(scale);
          }
        })
        .catch(() => {});
    }
    const stopZoom = bridge?.onZoomChanged?.(({ scale }) => {
      if (!cancelled && Number.isFinite(scale) && scale > 0) {
        setZoom(scale);
      }
    });

    return () => {
      cancelled = true;
      window.removeEventListener('resize', syncWindowState);
      stopZoom?.();
    };
  }, [customTitlebar, isWindows]);

  const value = useMemo<DesktopWindowStateContextValue>(() => {
    const metrics = computeDesktopWindowMetrics({ platform, fullscreen, zoom });
    return {
      platform,
      customTitlebar,
      enabled,
      isWindows,
      fullscreen,
      maximized,
      ...metrics,
      syncMaximized,
    };
  }, [platform, customTitlebar, enabled, isWindows, fullscreen, maximized, zoom, syncMaximized]);

  return (
    <MacWindowChromeContext.Provider value={value}>
      {children}
    </MacWindowChromeContext.Provider>
  );
}

export function useMacWindowChrome(): MacWindowChrome {
  const ctx = useContext(MacWindowChromeContext);
  const slot = useContext(MacCollapsedToolbarContext);
  if (ctx) {
    return {
      platform: ctx.platform,
      customTitlebar: ctx.customTitlebar,
      enabled: ctx.enabled,
      isWindows: ctx.isWindows,
      fullscreen: ctx.fullscreen,
      maximized: ctx.maximized,
      titlebarHeightPx: ctx.titlebarHeightPx,
      trafficLightClearancePx: ctx.trafficLightClearancePx,
      windowsCaptionButtonWidthPx: ctx.windowsCaptionButtonWidthPx,
      windowsCaptionIconSizePx: ctx.windowsCaptionIconSizePx,
      windowsControlsClearancePx: ctx.windowsControlsClearancePx,
      mainHeaderRightClearancePx: slot.mainColumnTouchesTopRight
        ? ctx.windowsControlsClearancePx
        : 0,
      rightDockHeaderRightClearancePx: ctx.windowsControlsClearancePx,
      rightDockHasTabBar: slot.rightDockHasTabBar,
      collapsedToolbar: ctx.customTitlebar ? slot.collapsedToolbar : null,
    };
  }
  const platform = detectTauriTitlebarPlatform();
  const customTitlebar = platform !== null;
  const enabled = platform === 'macos';
  const isWindows = platform === 'windows';
  const metrics = computeDesktopWindowMetrics({ platform, fullscreen: false, zoom: 1 });
  return {
    platform,
    customTitlebar,
    enabled,
    isWindows,
    fullscreen: false,
    maximized: false,
    ...metrics,
    mainHeaderRightClearancePx: slot.mainColumnTouchesTopRight
      ? metrics.windowsControlsClearancePx
      : 0,
    rightDockHeaderRightClearancePx: metrics.windowsControlsClearancePx,
    rightDockHasTabBar: slot.rightDockHasTabBar,
    collapsedToolbar: customTitlebar ? slot.collapsedToolbar : null,
  };
}

/**
 * Windows 11-style caption controls (`Minimize`, `Maximize / Restore`, `Close`)
 * pinned to the top-right corner of the undecorated Tauri window.
 */
export function WindowsCaptionControls() {
  const ctx = useContext(MacWindowChromeContext);
  if (!ctx || !ctx.isWindows || ctx.fullscreen) {
    return null;
  }

  const buttonStyle = {
    width: `${ctx.windowsCaptionButtonWidthPx}px`,
    height: `${ctx.titlebarHeightPx}px`,
  };
  const iconSize = ctx.windowsCaptionIconSizePx;

  const handleMinimize = () => {
    try {
      void getCurrentWindow().minimize().catch(() => {});
    } catch {
      // Ignore missing Tauri IPC in tests.
    }
  };

  const handleToggleMaximize = () => {
    try {
      void getCurrentWindow()
        .toggleMaximize()
        .then(() => ctx.syncMaximized())
        .catch(() => {});
    } catch {
      // Ignore missing Tauri IPC in tests.
    }
  };

  const handleClose = () => {
    try {
      void getCurrentWindow().close().catch(() => {});
    } catch {
      // Ignore missing Tauri IPC in tests.
    }
  };

  const maxLabel = ctx.maximized ? t('Restore') : t('Maximize');

  return (
    <div
      data-testid="windows-caption-controls"
      data-tauri-drag-region="false"
      onMouseDown={(e) => e.stopPropagation()}
      style={{ height: `${ctx.titlebarHeightPx}px` }}
      className="pointer-events-auto absolute top-0 right-0 z-[90] flex select-none items-stretch"
    >
      <button
        type="button"
        data-testid="windows-caption-minimize"
        data-tauri-drag-region="false"
        onClick={handleMinimize}
        style={buttonStyle}
        title={t('Minimize')}
        aria-label={t('Minimize')}
        className="flex items-center justify-center text-agent-foreground/80 transition-colors duration-100 hover:bg-agent-foreground/[0.07] hover:text-agent-foreground active:bg-agent-foreground/[0.12]"
      >
        <svg
          width={iconSize}
          height={iconSize}
          viewBox="0 0 10 10"
          fill="none"
          aria-hidden="true"
          shapeRendering="crispEdges"
        >
          <path d="M0 5H10" stroke="currentColor" strokeWidth="1" />
        </svg>
      </button>
      <button
        type="button"
        data-testid="windows-caption-maximize"
        data-tauri-drag-region="false"
        data-maximized={ctx.maximized ? 'true' : 'false'}
        onClick={handleToggleMaximize}
        style={buttonStyle}
        title={maxLabel}
        aria-label={maxLabel}
        className="flex items-center justify-center text-agent-foreground/80 transition-colors duration-100 hover:bg-agent-foreground/[0.07] hover:text-agent-foreground active:bg-agent-foreground/[0.12]"
      >
        {ctx.maximized ? (
          <svg
            width={iconSize}
            height={iconSize}
            viewBox="0 0 10 10"
            fill="none"
            aria-hidden="true"
            shapeRendering="crispEdges"
          >
            <rect
              x="0.5"
              y="2.5"
              width="7"
              height="7"
              stroke="currentColor"
              strokeWidth="1"
            />
            <path
              d="M2.5 2.5V0.5H9.5V7.5H7.5"
              stroke="currentColor"
              strokeWidth="1"
            />
          </svg>
        ) : (
          <svg
            width={iconSize}
            height={iconSize}
            viewBox="0 0 10 10"
            fill="none"
            aria-hidden="true"
            shapeRendering="crispEdges"
          >
            <rect
              x="0.5"
              y="0.5"
              width="9"
              height="9"
              stroke="currentColor"
              strokeWidth="1"
            />
          </svg>
        )}
      </button>
      <button
        type="button"
        data-testid="windows-caption-close"
        data-tauri-drag-region="false"
        onClick={handleClose}
        style={buttonStyle}
        title={t('Close')}
        aria-label={t('Close')}
        className="flex items-center justify-center text-agent-foreground/80 transition-colors duration-100 hover:bg-[#e81123] hover:text-white active:bg-[#c50f1f] active:text-white"
      >
        <svg
          width={iconSize}
          height={iconSize}
          viewBox="0 0 10 10"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5"
            stroke="currentColor"
            strokeWidth="1"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </div>
  );
}

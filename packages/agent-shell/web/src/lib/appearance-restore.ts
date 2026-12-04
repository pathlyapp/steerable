/**
 * 启动时把用户数据目录里的界面选择套回这一页。
 * 页面存储里已有、后端还没有的选择会补写上去，换端口后还能读到。
 */

import { COLOR_SCHEME_STORAGE_KEY, isColorScheme, writeColorScheme } from '@/lib/color-scheme';
import { getHostBridge, type HostBridge } from '@/lib/host-bridge';
import { LOCALE_STORAGE_KEY } from '@/i18n/translate';
import { setLocale } from '@/i18n/runtime';
import {
  snapUiScale,
  UI_SCALE_DEFAULT,
  UI_SCALE_STORAGE_KEY,
  writeUiScale,
} from '@/lib/ui-scale';
import {
  readRemoteAppearance,
  rememberAppearance,
  type RemoteAppearancePatch,
} from '@/lib/appearance-remote';

const RESTORE_TIMEOUT_MS = 2000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

async function readHostZoom(bridge: HostBridge | null): Promise<number | null> {
  if (!bridge?.getZoom) return null;
  try {
    return snapUiScale(await bridge.getZoom());
  } catch {
    return null;
  }
}

function localPatch(): RemoteAppearancePatch {
  const patch: RemoteAppearancePatch = {};
  if (typeof localStorage === 'undefined') return patch;
  const scheme = localStorage.getItem(COLOR_SCHEME_STORAGE_KEY);
  if (isColorScheme(scheme)) patch.colorScheme = scheme;
  const locale = localStorage.getItem(LOCALE_STORAGE_KEY);
  if (locale) patch.locale = locale;
  const rawScale = localStorage.getItem(UI_SCALE_STORAGE_KEY);
  if (rawScale) {
    const scale = snapUiScale(Number(rawScale));
    if (scale !== UI_SCALE_DEFAULT) patch.uiScale = scale;
  }
  return patch;
}

export async function restoreAppearancePreferences(): Promise<void> {
  try {
    const read = await withTimeout(readRemoteAppearance(), RESTORE_TIMEOUT_MS);
    if (!read || read.status === 'unavailable') return;
    const bridge = getHostBridge();
    if (read.status === 'ready') {
      if (isColorScheme(read.settings.colorScheme)) writeColorScheme(read.settings.colorScheme);
      if (read.settings.locale) setLocale(read.settings.locale);
      await restoreZoom(read.settings.uiScale, bridge);
      return;
    }
    const patch = localPatch();
    if (patch.uiScale == null) {
      const hostScale = await readHostZoom(bridge);
      if (hostScale != null && hostScale !== UI_SCALE_DEFAULT) patch.uiScale = hostScale;
    }
    if (patch.locale || patch.colorScheme || patch.uiScale != null) await rememberAppearance(patch);
  } catch {
    // 读不到已保存的选择时，沿用这一页已经套上的值。
  }
}

/**
 * 桌面端的窗口缩放已经从 window-state 套上。它不是 100% 时以它为准，
 * 避免启动页把菜单刚改过的大小盖回去。窗口仍是 100%、后端另有大小时，
 * 用后端的值，这样换端口后仍能回到上次的界面大小。
 */
async function restoreZoom(saved: number | undefined, bridge: HostBridge | null): Promise<void> {
  const stored = typeof saved === 'number' ? snapUiScale(saved) : null;
  const hostScale = await readHostZoom(bridge);
  if (hostScale != null && hostScale !== UI_SCALE_DEFAULT) {
    writeUiScale(hostScale);
    if (stored !== hostScale) await rememberAppearance({ uiScale: hostScale });
    return;
  }
  if (stored == null || stored === UI_SCALE_DEFAULT) return;
  writeUiScale(stored);
  if (!bridge?.setZoom) return;
  void bridge.setZoom(stored).catch(() => undefined);
}

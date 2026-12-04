/**
 * 启动时把外观和界面大小套到文档上，并跟着系统深色与其他标签页改。
 *
 * `index.html` 里有一段同键的内联脚本，避免模块加载前闪一下浅色或 100%。
 */

import { rememberAppearance } from '@/lib/appearance-remote';
import { applyColorScheme, COLOR_SCHEME_STORAGE_KEY, readColorScheme } from '@/lib/color-scheme';
import { getHostBridge } from '@/lib/host-bridge';
import { snapUiScale, syncDocumentUiScale, UI_SCALE_DEFAULT, UI_SCALE_STORAGE_KEY } from '@/lib/ui-scale';

/** 套用当前偏好，并在系统外观或其他标签页变化时重套。返回解除监听。 */
export function installAppearancePreferences(): () => void {
  if (typeof window === 'undefined') return () => undefined;
  applyColorScheme(readColorScheme());
  syncDocumentUiScale();

  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const onMedia = () => {
    if (readColorScheme() === 'system') applyColorScheme('system');
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === COLOR_SCHEME_STORAGE_KEY) applyColorScheme(readColorScheme());
    if (event.key === UI_SCALE_STORAGE_KEY) syncDocumentUiScale();
  };
  const offZoom = getHostBridge()?.onZoomChanged?.(({ scale }) => {
    const next = snapUiScale(scale);
    rememberAppearance({ uiScale: next === UI_SCALE_DEFAULT ? null : next });
  });
  media.addEventListener('change', onMedia);
  window.addEventListener('storage', onStorage);
  return () => {
    offZoom?.();
    media.removeEventListener('change', onMedia);
    window.removeEventListener('storage', onStorage);
  };
}

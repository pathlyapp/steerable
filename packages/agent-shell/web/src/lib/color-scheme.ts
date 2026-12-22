/**
 * 外观：浅色 / 深色 / 跟随系统。
 *
 * 默认浅色，和原先不跟系统深色的画布一致。选中结果写在 localStorage，
 * 并立刻反映到 `<html class="dark">`。真正的配色在 styles/index.css 的 `.dark`。
 * 同时写进用户数据目录，换端口重启后还能读回来。
 */

import { useEffect, useState } from 'react';
import { rememberAppearance } from '@/lib/appearance-remote';

export const COLOR_SCHEME_STORAGE_KEY = 'agent-color-scheme';
export const COLOR_SCHEME_EVENT = 'agent-color-scheme-changed';

export const COLOR_SCHEMES = ['light', 'dark', 'system'] as const;
export type ColorScheme = (typeof COLOR_SCHEMES)[number];
export const DEFAULT_COLOR_SCHEME: ColorScheme = 'light';

export function isColorScheme(value: unknown): value is ColorScheme {
  return value === 'light' || value === 'dark' || value === 'system';
}

export function readColorScheme(): ColorScheme {
  if (typeof localStorage === 'undefined') return DEFAULT_COLOR_SCHEME;
  const raw = localStorage.getItem(COLOR_SCHEME_STORAGE_KEY);
  return isColorScheme(raw) ? raw : DEFAULT_COLOR_SCHEME;
}

export function systemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** 当前选项解析成要不要给根节点加上 `.dark`。 */
export function prefersDark(scheme: ColorScheme): boolean {
  if (scheme === 'dark') return true;
  if (scheme === 'light') return false;
  return systemPrefersDark();
}

/** 当前文档是否处于深色外观（以 `<html class="dark">` 为准，未挂载到 DOM 时回退偏好）。 */
export function isDarkDocument(): boolean {
  if (typeof document !== 'undefined') {
    if (document.documentElement.classList.contains('dark')) return true;
    if (document.documentElement.style.colorScheme === 'light') return false;
    if (document.documentElement.style.colorScheme === 'dark') return true;
  }
  return prefersDark(readColorScheme());
}

export function applyColorScheme(scheme: ColorScheme): void {
  if (typeof document === 'undefined') return;
  const dark = prefersDark(scheme);
  document.documentElement.classList.toggle('dark', dark);
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
}

export function writeColorScheme(scheme: ColorScheme): void {
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(COLOR_SCHEME_STORAGE_KEY, scheme);
  }
  applyColorScheme(scheme);
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<ColorScheme>(COLOR_SCHEME_EVENT, { detail: scheme }));
}

export function persistColorScheme(scheme: ColorScheme): void {
  writeColorScheme(scheme);
  rememberAppearance({ colorScheme: scheme });
}

/** 当前页与跨标签的外观变更都会刷新。 */
export function useColorScheme(): ColorScheme {
  const [scheme, setScheme] = useState(readColorScheme);
  useEffect(() => {
    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent<ColorScheme>).detail;
      setScheme(isColorScheme(detail) ? detail : readColorScheme());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === COLOR_SCHEME_STORAGE_KEY) {
        setScheme(isColorScheme(event.newValue) ? event.newValue : DEFAULT_COLOR_SCHEME);
      }
    };
    window.addEventListener(COLOR_SCHEME_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(COLOR_SCHEME_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  return scheme;
}

/** 订阅当前文档是否处于深色模式（覆盖手动切换、跨标签同步与跟随系统深浅色变化）。 */
export function useDarkMode(): boolean {
  const [dark, setDark] = useState(isDarkDocument);
  useEffect(() => {
    const sync = () => setDark(isDarkDocument());
    sync();

    const observer =
      typeof MutationObserver !== 'undefined' && typeof document !== 'undefined'
        ? new MutationObserver(sync)
        : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    });

    const media =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    media?.addEventListener?.('change', sync);
    window.addEventListener(COLOR_SCHEME_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      observer?.disconnect();
      media?.removeEventListener?.('change', sync);
      window.removeEventListener(COLOR_SCHEME_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return dark;
}

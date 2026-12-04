/**
 * 界面大小。80%–200%，步长 10%，和桌面端 webview 缩放同一套档位。
 *
 * 根字号默认 110%（1rem = 17.6px），100% 档位本身就是原生 1:1 渲染。
 * 网页端调整档位改 `<html>` 的 `--agent-ui-scale`，由样式里的 `zoom` 把文字、
 * 间距、边框和像素宽度一起缩放。桌面端已经用 webview 缩放做同一件事，不能再叠一层。
 */

import { useEffect, useState } from 'react';
import { rememberAppearance } from '@/lib/appearance-remote';
import { getHostBridge } from '@/lib/host-bridge';

export const UI_SCALE_STORAGE_KEY = 'agent-ui-scale';
export const UI_SCALE_EVENT = 'agent-ui-scale-changed';
export const UI_SCALE_MIN = 0.8;
export const UI_SCALE_MAX = 2;
export const UI_SCALE_DEFAULT = 1;

export function snapUiScale(scale: number): number {
  if (!Number.isFinite(scale)) return UI_SCALE_DEFAULT;
  const tenths = Math.round(scale * 10);
  const clamped = Math.min(UI_SCALE_MAX * 10, Math.max(UI_SCALE_MIN * 10, tenths));
  return clamped / 10;
}

/** 从当前档位走 `direction` 步。`direction` 为 0 时只做吸附。 */
export function stepUiScale(scale: number, direction: -1 | 0 | 1): number {
  const base = snapUiScale(scale);
  return snapUiScale(Math.round((base + direction * 0.1) * 10) / 10);
}

/** 桌面宿主自己缩放 webview。网页端才写文档上的 zoom。 */
export function documentOwnsUiScale(): boolean {
  return !getHostBridge()?.getZoom;
}

export function readUiScale(): number {
  if (typeof localStorage === 'undefined') return UI_SCALE_DEFAULT;
  const raw = localStorage.getItem(UI_SCALE_STORAGE_KEY);
  if (raw == null || raw === '') return UI_SCALE_DEFAULT;
  return snapUiScale(Number(raw));
}

export function applyUiScale(scale: number): void {
  if (typeof document === 'undefined') return;
  const next = snapUiScale(scale);
  const root = document.documentElement;
  if (next === UI_SCALE_DEFAULT) root.style.removeProperty('--agent-ui-scale');
  else root.style.setProperty('--agent-ui-scale', String(next));
}

/** 宿主接管缩放时清掉文档 zoom，避免和 webview 缩放叠乘。 */
export function syncDocumentUiScale(): void {
  if (!documentOwnsUiScale()) {
    if (typeof document !== 'undefined') {
      document.documentElement.style.removeProperty('--agent-ui-scale');
    }
    return;
  }
  applyUiScale(readUiScale());
}

export function writeUiScale(scale: number): number {
  const next = snapUiScale(scale);
  if (typeof localStorage !== 'undefined') {
    if (next === UI_SCALE_DEFAULT) localStorage.removeItem(UI_SCALE_STORAGE_KEY);
    else localStorage.setItem(UI_SCALE_STORAGE_KEY, String(next));
  }
  if (documentOwnsUiScale()) applyUiScale(next);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<number>(UI_SCALE_EVENT, { detail: next }));
  }
  return next;
}

export function persistUiScale(scale: number): number {
  const next = writeUiScale(scale);
  rememberAppearance({ uiScale: next === UI_SCALE_DEFAULT ? null : next });
  return next;
}

/** 当前页与跨标签的界面大小变更都会刷新。 */
export function useUiScale(): number {
  const [scale, setScale] = useState(readUiScale);
  useEffect(() => {
    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent<number>).detail;
      setScale(typeof detail === 'number' ? snapUiScale(detail) : readUiScale());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === UI_SCALE_STORAGE_KEY) setScale(readUiScale());
    };
    window.addEventListener(UI_SCALE_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(UI_SCALE_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  return scale;
}

/**
 * 把界面选择写到本机后端。没有后端时静默跳过，页面存储仍生效。
 *
 * 桌面壳每次启动换端口，页面存储跟着端口走；这里的记录在用户数据目录里。
 */

import { getHostBridge } from '@/lib/host-bridge';

export interface RemoteAppearance {
  locale?: string;
  colorScheme?: 'light' | 'dark' | 'system';
  uiScale?: number;
}

/** `uiScale: null` 清掉已保存的界面大小。缺省字段保持原值。 */
export interface RemoteAppearancePatch {
  locale?: string;
  colorScheme?: RemoteAppearance['colorScheme'];
  uiScale?: number | null;
}

export type RemoteAppearanceRead =
  | { status: 'missing' }
  | { status: 'ready'; settings: RemoteAppearance }
  | { status: 'unavailable' };

const PATH = '/api/v2/local-settings/appearance';

let pending = Promise.resolve();

export function rememberAppearance(patch: RemoteAppearancePatch): Promise<void> {
  const request = getHostBridge()?.localBackend?.request;
  if (!request) return Promise.resolve();
  pending = pending
    .then(() => request({ method: 'POST', path: PATH, body: patch }))
    .then(
      () => undefined,
      () => undefined,
    );
  return pending;
}

export function parseRemoteAppearance(data: unknown): RemoteAppearanceRead {
  if (data == null) return { status: 'missing' };
  if (typeof data !== 'object' || Array.isArray(data)) return { status: 'unavailable' };
  const record = data as Record<string, unknown>;
  const settings: RemoteAppearance = {};
  if (record.colorScheme === 'light' || record.colorScheme === 'dark' || record.colorScheme === 'system') {
    settings.colorScheme = record.colorScheme;
  }
  if (typeof record.locale === 'string' && record.locale.trim()) settings.locale = record.locale;
  if (typeof record.uiScale === 'number' && Number.isFinite(record.uiScale)) settings.uiScale = record.uiScale;
  return { status: 'ready', settings };
}

export async function readRemoteAppearance(): Promise<RemoteAppearanceRead> {
  const request = getHostBridge()?.localBackend?.request;
  if (!request) return { status: 'unavailable' };
  try {
    return parseRemoteAppearance(await request<unknown>({ method: 'GET', path: PATH }));
  } catch {
    return { status: 'unavailable' };
  }
}

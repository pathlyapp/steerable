/**
 * 界面选择：语言、外观、界面大小。
 *
 * 存在 `settings_kv`（key = `appearance_settings`）。桌面壳每次启动换一个
 * 本机端口，页面存储跟着端口走，只写在页面里的话重启后是空的。
 * 启动页用下面这三个键把已保存的值写回页面存储，和渲染层用的是同一串：
 * `agent-color-scheme`、`agent-shell.locale`、`agent-ui-scale`。
 */

export const APPEARANCE_COLOR_SCHEME_KEY = 'agent-color-scheme';
export const APPEARANCE_LOCALE_KEY = 'agent-shell.locale';
export const APPEARANCE_UI_SCALE_KEY = 'agent-ui-scale';

export const APPEARANCE_COLOR_SCHEMES = ['light', 'dark', 'system'] as const;
export type AppearanceColorScheme = (typeof APPEARANCE_COLOR_SCHEMES)[number];

export interface AppearanceSettings {
  locale?: string;
  colorScheme?: AppearanceColorScheme;
  uiScale?: number;
}

/** `uiScale: null` 清掉已保存的界面大小，下次回到 100%。缺省字段保持原值。 */
export interface AppearanceSettingsPatch {
  locale?: string;
  colorScheme?: string;
  uiScale?: number | null;
}

const LOCALE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;

export function normalizeAppearanceLocale(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const locale = raw.trim().toLowerCase();
  if (!LOCALE_PATTERN.test(locale)) return undefined;
  return locale;
}

export function normalizeAppearanceColorScheme(raw: unknown): AppearanceColorScheme | undefined {
  return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : undefined;
}

/** 80%–200%，步长 10%。和渲染层 `ui-scale.ts` 的 `snapUiScale` 同一套。 */
export function normalizeAppearanceUiScale(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const tenths = Math.round(raw * 10);
  const clamped = Math.min(20, Math.max(8, tenths));
  return clamped / 10;
}

export function mergeAppearanceSettings(
  current: AppearanceSettings | null | undefined,
  patch: AppearanceSettingsPatch,
): AppearanceSettings {
  const next: AppearanceSettings = {};
  const locale = patch.locale === undefined
    ? current?.locale
    : normalizeAppearanceLocale(patch.locale) ?? current?.locale;
  const colorScheme = patch.colorScheme === undefined
    ? current?.colorScheme
    : normalizeAppearanceColorScheme(patch.colorScheme) ?? current?.colorScheme;
  let uiScale = current?.uiScale;
  if (patch.uiScale === null) uiScale = undefined;
  else if (patch.uiScale !== undefined) {
    uiScale = normalizeAppearanceUiScale(patch.uiScale) ?? current?.uiScale;
  }
  if (locale) next.locale = locale;
  if (colorScheme) next.colorScheme = colorScheme;
  if (uiScale !== undefined) next.uiScale = uiScale;
  return next;
}

export function normalizeAppearanceSettings(raw: unknown): AppearanceSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  return mergeAppearanceSettings(null, {
    locale: typeof record.locale === 'string' ? record.locale : undefined,
    colorScheme: typeof record.colorScheme === 'string' ? record.colorScheme : undefined,
    uiScale: typeof record.uiScale === 'number' ? record.uiScale : undefined,
  });
}

/** 注入到 index.html `<head>` 最前，让页面自己的脚本读到已保存的选择。 */
export function appearanceBootstrapScript(settings: AppearanceSettings | null | undefined): string {
  if (!settings) return '';
  const lines: string[] = [];
  if (settings.colorScheme) {
    lines.push(
      `localStorage.setItem(${JSON.stringify(APPEARANCE_COLOR_SCHEME_KEY)},${JSON.stringify(settings.colorScheme)})`,
    );
  }
  if (settings.locale) {
    lines.push(
      `localStorage.setItem(${JSON.stringify(APPEARANCE_LOCALE_KEY)},${JSON.stringify(settings.locale)})`,
    );
  }
  if (typeof settings.uiScale === 'number') {
    lines.push(
      `localStorage.setItem(${JSON.stringify(APPEARANCE_UI_SCALE_KEY)},${JSON.stringify(String(settings.uiScale))})`,
    );
  }
  if (lines.length === 0) return '';
  return `<script>try{${lines.join(';')}}catch(e){}</script>`;
}

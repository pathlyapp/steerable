import { useEffect, useState } from 'react';
import {
  persistColorScheme,
  useColorScheme,
  type ColorScheme,
} from '@/lib/color-scheme';
import {
  THINKING_DISPLAY_OPTIONS,
  persistThinkingDisplay,
  useThinkingDisplay,
  type ThinkingDisplayMode,
} from '@/lib/show-thinking-content';
import { persistUiScale, stepUiScale, useUiScale } from '@/lib/ui-scale';
import { getHostBridge } from '@/lib/host-bridge';
import { localeEndonym, supportedLocales, useI18n } from '@/i18n';
import { SettingRow, SettingSection, SettingSegmented } from './primitives';

function ThemeRow() {
  const { t } = useI18n();
  const scheme = useColorScheme();
  return (
    <SettingRow
      testId="color-scheme"
      title={t('Theme')}
      description={t('Light, dark, or match the system appearance.')}
      control={
        <SettingSegmented<ColorScheme>
          value={scheme}
          ariaLabel={t('Theme')}
          testId="color-scheme-toggle"
          onChange={persistColorScheme}
          options={[
            { value: 'light', label: t('Light'), testId: 'color-scheme-light' },
            { value: 'dark', label: t('Dark'), testId: 'color-scheme-dark' },
            {
              value: 'system',
              label: t('Follow system'),
              testId: 'color-scheme-system',
            },
          ]}
        />
      }
    />
  );
}

function InterfaceScaleRow() {
  const { t } = useI18n();
  const localScale = useUiScale();
  const hostZoom = getHostBridge()?.getZoom;
  const [hostScale, setHostScale] = useState<number | null>(null);

  useEffect(() => {
    const zoom = getHostBridge();
    if (!zoom?.getZoom) return;
    let active = true;
    void zoom.getZoom().then((next) => {
      if (active) setHostScale(next);
    });
    const off = zoom.onZoomChanged?.((payload) => setHostScale(payload.scale));
    return () => {
      active = false;
      off?.();
    };
  }, []);

  const hostOwned = hostZoom != null;

  const scale = hostOwned ? hostScale : localScale;
  if (scale == null) return null;
  const percent = Math.round(scale * 100);
  const apply = (next: number) => {
    const saved = persistUiScale(next);
    if (!hostOwned) return;
    setHostScale(saved);
    void getHostBridge()?.setZoom?.(saved);
  };
  return (
    <SettingRow
      testId="interface-zoom"
      title={t('Interface size')}
      description={t('Scales text, spacing, and controls together.')}
      control={
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="flex h-7 w-7 items-center justify-center rounded-md border border-agent-border bg-agent-canvas text-sm text-agent-foreground transition-colors hover:bg-agent-muted/60 disabled:opacity-30"
            aria-label={t('Zoom out')}
            data-testid="interface-zoom-out"
            disabled={percent <= 80}
            onClick={() => apply(stepUiScale(scale, -1))}
          >
            −
          </button>
          <span
            className="min-w-[3.25rem] text-center font-mono text-xs tabular-nums text-agent-foreground"
            data-testid="interface-zoom-level"
          >
            {percent}%
          </span>
          <button
            type="button"
            className="flex h-7 w-7 items-center justify-center rounded-md border border-agent-border bg-agent-canvas text-sm text-agent-foreground transition-colors hover:bg-agent-muted/60 disabled:opacity-30"
            aria-label={t('Zoom in')}
            data-testid="interface-zoom-in"
            disabled={percent >= 200}
            onClick={() => apply(stepUiScale(scale, 1))}
          >
            +
          </button>
          <button
            type="button"
            className="h-7 rounded-md border border-agent-border bg-agent-canvas px-2.5 text-xs text-agent-muted-foreground transition-colors hover:bg-agent-muted/60 hover:text-agent-foreground"
            data-testid="interface-zoom-reset"
            onClick={() => apply(1)}
          >
            {t('Reset')}
          </button>
        </div>
      }
    />
  );
}

/**
 * 界面偏好（Codex 式细分割线行）：
 *   - 语言切换（多语言产品时显示，右侧紧凑分段器）；
 *   - 外观（浅色 / 深色 / 跟随系统）；
 *   - 界面大小：文字、间距和控件一起缩放；
 *   - 思考过程正文展示档位（隐藏 / 显示5行 / 完整显示），立即写入 localStorage。
 * 语言、外观和界面大小同时写入用户数据目录，重启后读回。
 */
export function AppearanceSettingsPanel() {
  const { t, locale, setLocale } = useI18n();
  const mode = useThinkingDisplay();
  const locales = supportedLocales();

  return (
    <SettingSection title={t('Interface')}>
      {locales.length > 1 ? (
        <SettingRow
          testId="locale-settings"
          title={t('Language')}
          description={t('Display language for the application interface.')}
          control={
            <SettingSegmented
              value={locale}
              ariaLabel={t('Language')}
              testId="locale-toggle"
              onChange={setLocale}
              options={locales.map((item) => ({
                value: item,
                label: localeEndonym(item),
                testId: `locale-option-${item}`,
              }))}
            />
          }
        />
      ) : null}
      <ThemeRow />
      <InterfaceScaleRow />
      <SettingRow
        testId="appearance-settings-panel"
        title={t('Show thinking')}
        description={t(
          'Control how much thinking text is shown during the current turn. Collapses automatically once the turn ends.',
        )}
        control={
          <SettingSegmented<ThinkingDisplayMode>
            value={mode}
            ariaLabel={t('Show thinking')}
            testId="thinking-display-toggle"
            onChange={persistThinkingDisplay}
            options={THINKING_DISPLAY_OPTIONS.map((item) => ({
              value: item.mode,
              label: t(item.label),
              ariaLabel: t(item.label),
              testId: `thinking-display-${item.mode}`,
            }))}
          />
        }
      />
    </SettingSection>
  );
}

import { useEffect, useState } from 'react';
import {
  THINKING_DISPLAY_OPTIONS,
  persistThinkingDisplay,
  useThinkingDisplay,
  type ThinkingDisplayMode,
} from '@/lib/show-thinking-content';
import { getHostBridge } from '@/lib/host-bridge';
import { localeEndonym, supportedLocales, useI18n } from '@/i18n';
import { SettingRow, SettingSection, SettingSegmented } from './primitives';

function stepZoom(scale: number, direction: -1 | 1): number {
  const snapped = Math.round(scale * 10) / 10;
  const next = Math.round((snapped + direction * 0.1) * 10) / 10;
  return Math.min(2, Math.max(0.8, next));
}

function InterfaceZoomRow() {
  const { t } = useI18n();
  const [scale, setScale] = useState<number | null>(null);
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    const zoom = getHostBridge();
    if (!zoom?.getZoom) return;
    setAvailable(true);
    let active = true;
    void zoom.getZoom().then((next) => {
      if (active) setScale(next);
    });
    const off = zoom.onZoomChanged?.((payload) => setScale(payload.scale));
    return () => {
      active = false;
      off?.();
    };
  }, []);

  if (!available || scale == null) return null;
  const percent = Math.round(scale * 100);
  return (
    <SettingRow
      testId="interface-zoom"
      title={t('Interface zoom')}
      description={t('Adjust overall text size and control scale across the app.')}
      control={
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="flex h-7 w-7 items-center justify-center rounded-md border border-agent-border bg-agent-canvas text-sm text-agent-foreground transition-colors hover:bg-agent-muted/60 disabled:opacity-30"
            aria-label={t('Zoom out')}
            data-testid="interface-zoom-out"
            disabled={percent <= 80}
            onClick={() => {
              const next = stepZoom(scale, -1);
              setScale(next);
              void getHostBridge()?.setZoom?.(next);
            }}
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
            onClick={() => {
              const next = stepZoom(scale, 1);
              setScale(next);
              void getHostBridge()?.setZoom?.(next);
            }}
          >
            +
          </button>
          <button
            type="button"
            className="h-7 rounded-md border border-agent-border bg-agent-canvas px-2.5 text-xs text-agent-muted-foreground transition-colors hover:bg-agent-muted/60 hover:text-agent-foreground"
            data-testid="interface-zoom-reset"
            onClick={() => {
              setScale(1);
              void getHostBridge()?.setZoom?.(1);
            }}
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
 *   - 桌面客户端界面缩放；
 *   - 思考过程正文展示档位（隐藏 / 显示5行 / 完整显示），立即写入 localStorage。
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
      <InterfaceZoomRow />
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

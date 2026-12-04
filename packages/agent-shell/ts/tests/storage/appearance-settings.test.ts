import { describe, expect, it } from 'vitest';

import {
  appearanceBootstrapScript,
  mergeAppearanceSettings,
  normalizeAppearanceLocale,
  normalizeAppearanceUiScale,
} from '../../src/storage/appearance-settings.js';

describe('appearance settings', () => {
  it('keeps saved fields when a later change only names one of them', () => {
    const saved = mergeAppearanceSettings(null, {
      locale: 'zh',
      colorScheme: 'dark',
      uiScale: 1.24,
    });
    expect(saved).toEqual({ locale: 'zh', colorScheme: 'dark', uiScale: 1.2 });
    expect(mergeAppearanceSettings(saved, { colorScheme: 'system' })).toEqual({
      locale: 'zh',
      colorScheme: 'system',
      uiScale: 1.2,
    });
  });

  it('drops an invalid value and can clear the interface size', () => {
    const saved = mergeAppearanceSettings(
      { locale: 'en', colorScheme: 'dark', uiScale: 1.5 },
      { locale: '</script>', colorScheme: 'sepia', uiScale: null },
    );
    expect(saved).toEqual({ locale: 'en', colorScheme: 'dark' });
    expect(normalizeAppearanceLocale('ZH-CN')).toBe('zh-cn');
    expect(normalizeAppearanceLocale('not a locale')).toBeUndefined();
    expect(normalizeAppearanceUiScale(3)).toBe(2);
    expect(normalizeAppearanceUiScale(Number.NaN)).toBeUndefined();
  });

  it('writes the saved choice into the page before its own scripts run', () => {
    const script = appearanceBootstrapScript({
      locale: 'en',
      colorScheme: 'dark',
      uiScale: 1.2,
    });
    expect(script).toContain(`localStorage.setItem("agent-color-scheme","dark")`);
    expect(script).toContain(`localStorage.setItem("agent-shell.locale","en")`);
    expect(script).toContain(`localStorage.setItem("agent-ui-scale","1.2")`);
    expect(script.startsWith('<script>')).toBe(true);
    expect(appearanceBootstrapScript({})).toBe('');
    expect(appearanceBootstrapScript(null)).toBe('');
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { COLOR_SCHEME_STORAGE_KEY } from '@/lib/color-scheme';
import * as hostBridge from '@/lib/host-bridge';
import type { HostBridge } from '@/lib/host-bridge';
import { LOCALE_STORAGE_KEY } from '@/i18n/translate';
import { configureI18n, getLocale, resetI18nForTests } from '@/i18n/runtime';
import { UI_SCALE_STORAGE_KEY } from '@/lib/ui-scale';
import { restoreAppearancePreferences } from './appearance-restore';

afterEach(() => {
  localStorage.removeItem(COLOR_SCHEME_STORAGE_KEY);
  localStorage.removeItem(LOCALE_STORAGE_KEY);
  localStorage.removeItem(UI_SCALE_STORAGE_KEY);
  document.documentElement.classList.remove('dark');
  document.documentElement.style.colorScheme = '';
  document.documentElement.style.removeProperty('--agent-ui-scale');
  resetI18nForTests();
  vi.restoreAllMocks();
});

function bridge(request: HostBridge['localBackend']['request'], zoom?: Partial<HostBridge>): HostBridge {
  return {
    localBackend: { request },
    ...zoom,
  } as HostBridge;
}

describe('restoreAppearancePreferences', () => {
  it('applies the saved choice from the user data directory', async () => {
    configureI18n({
      locales: ['en', 'zh'],
      defaultLocale: 'zh',
      systemLocale: 'zh-CN',
      storage: localStorage,
    });
    const request = vi.fn(async (input: { method?: string }) => {
      if (input.method === 'GET') return { locale: 'en', colorScheme: 'dark', uiScale: 1.4 };
      return {};
    });
    vi.spyOn(hostBridge, 'getHostBridge').mockReturnValue(bridge(request as HostBridge['localBackend']['request']));

    await restoreAppearancePreferences();

    expect(getLocale()).toBe('en');
    expect(localStorage.getItem(COLOR_SCHEME_STORAGE_KEY)).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem(UI_SCALE_STORAGE_KEY)).toBe('1.4');
    expect(document.documentElement.style.getPropertyValue('--agent-ui-scale')).toBe('1.4');
    expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'POST' }));
  });

  it('uploads a page choice that the backend has not stored yet', async () => {
    configureI18n({
      locales: ['en', 'zh'],
      defaultLocale: 'zh',
      systemLocale: 'zh-CN',
      storage: localStorage,
    });
    localStorage.setItem(COLOR_SCHEME_STORAGE_KEY, 'system');
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    const request = vi.fn(async () => null);
    vi.spyOn(hostBridge, 'getHostBridge').mockReturnValue(bridge(request as HostBridge['localBackend']['request']));

    await restoreAppearancePreferences();

    expect(request).toHaveBeenCalledWith({
      method: 'POST',
      path: '/api/v2/local-settings/appearance',
      body: { colorScheme: 'system', locale: 'en' },
    });
  });

  it('keeps a desktop zoom the window already restored', async () => {
    const setZoom = vi.fn(async (scale: number) => scale);
    const request = vi.fn(async (input: { method?: string }) => {
      if (input.method === 'GET') return { uiScale: 1.2 };
      return {};
    });
    vi.spyOn(hostBridge, 'getHostBridge').mockReturnValue(
      bridge(request as HostBridge['localBackend']['request'], {
        getZoom: async () => 1.6,
        setZoom,
      }),
    );

    await restoreAppearancePreferences();

    expect(setZoom).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith({
      method: 'POST',
      path: '/api/v2/local-settings/appearance',
      body: { uiScale: 1.6 },
    });
  });

  it('applies a saved size when the desktop window is still at 100%', async () => {
    const setZoom = vi.fn(async (scale: number) => scale);
    const request = vi.fn(async (input: { method?: string }) => {
      if (input.method === 'GET') return { uiScale: 1.3 };
      return {};
    });
    vi.spyOn(hostBridge, 'getHostBridge').mockReturnValue(
      bridge(request as HostBridge['localBackend']['request'], {
        getZoom: async () => 1,
        setZoom,
      }),
    );

    await restoreAppearancePreferences();

    expect(setZoom).toHaveBeenCalledWith(1.3);
    expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'POST' }));
  });
});

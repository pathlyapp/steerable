import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COLOR_SCHEME_STORAGE_KEY } from '@/lib/color-scheme';
import { SHOW_THINKING_CONTENT_STORAGE_KEY } from '@/lib/show-thinking-content';
import { UI_SCALE_STORAGE_KEY } from '@/lib/ui-scale';
import * as hostBridge from '@/lib/host-bridge';
import type { HostBridge } from '@/lib/host-bridge';
import { I18nProvider } from '@/i18n';
import { configureI18n, registerLocale, resetI18nForTests } from '@/i18n/runtime';
import { AppearanceSettingsPanel } from './AppearanceSettingsPanel';

afterEach(() => {
  cleanup();
  localStorage.removeItem(SHOW_THINKING_CONTENT_STORAGE_KEY);
  localStorage.removeItem(COLOR_SCHEME_STORAGE_KEY);
  localStorage.removeItem(UI_SCALE_STORAGE_KEY);
  localStorage.removeItem('agent-shell.locale');
  document.documentElement.classList.remove('dark');
  document.documentElement.style.colorScheme = '';
  document.documentElement.style.removeProperty('--agent-ui-scale');
  resetI18nForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AppearanceSettingsPanel', () => {
  it('defaults to 显示5行', () => {
    render(<AppearanceSettingsPanel />);
    expect(screen.getByTestId('thinking-display-peek').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('thinking-display-hidden').getAttribute('aria-checked')).toBe(
      'false',
    );
    expect(screen.getByTestId('thinking-display-full').getAttribute('aria-checked')).toBe('false');
  });

  it('persists the segmented choice immediately', () => {
    render(<AppearanceSettingsPanel />);
    fireEvent.click(screen.getByTestId('thinking-display-hidden'));
    expect(screen.getByTestId('thinking-display-hidden').getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem(SHOW_THINKING_CONTENT_STORAGE_KEY)).toBe('hidden');
    fireEvent.click(screen.getByTestId('thinking-display-full'));
    expect(screen.getByTestId('thinking-display-full').getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem(SHOW_THINKING_CONTENT_STORAGE_KEY)).toBe('full');
    fireEvent.click(screen.getByTestId('thinking-display-peek'));
    expect(screen.getByTestId('thinking-display-peek').getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem(SHOW_THINKING_CONTENT_STORAGE_KEY)).toBe('peek');
  });

  it('hides the language switch when the product ships one locale', () => {
    configureI18n({
      locales: ['zh'],
      defaultLocale: 'zh',
      systemLocale: 'en-US',
      storage: { getItem: () => null, setItem: () => undefined },
    });
    render(<AppearanceSettingsPanel />);
    expect(screen.queryByTestId('locale-toggle')).toBeNull();
  });

  it('switches chrome between English and Chinese when both are shipped', () => {
    registerLocale('zh', { Language: '语言', Hide: '隐藏' });
    configureI18n({
      locales: ['en', 'zh'],
      defaultLocale: 'en',
      systemLocale: 'en',
      storage: { getItem: () => null, setItem: () => undefined },
    });
    const setHostLocale = vi.fn();
    vi.spyOn(hostBridge, 'getHostBridge').mockReturnValue({
      setLocale: setHostLocale,
    } as unknown as HostBridge);
    render(
      <I18nProvider>
        <AppearanceSettingsPanel />
      </I18nProvider>,
    );
    expect(screen.getByTestId('locale-settings').textContent).toContain('Language');
    fireEvent.click(screen.getByTestId('locale-option-zh'));
    expect(screen.getByTestId('locale-settings').textContent).toContain('语言');
    expect(screen.getByTestId('thinking-display-hidden').textContent).toBe('隐藏');
    expect(setHostLocale).toHaveBeenCalledWith('zh');
  });

  it('defaults to light and applies dark or the system appearance immediately', () => {
    render(<AppearanceSettingsPanel />);
    expect(screen.getByTestId('color-scheme-light').getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.classList.contains('dark')).toBe(false);

    fireEvent.click(screen.getByTestId('color-scheme-dark'));
    expect(screen.getByTestId('color-scheme-dark').getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem(COLOR_SCHEME_STORAGE_KEY)).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe('dark');

    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: true,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      })),
    );
    fireEvent.click(screen.getByTestId('color-scheme-system'));
    expect(localStorage.getItem(COLOR_SCHEME_STORAGE_KEY)).toBe('system');
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    fireEvent.click(screen.getByTestId('color-scheme-light'));
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe('light');
  });

  it('scales the document from the settings row when the host has no zoom controls', () => {
    render(<AppearanceSettingsPanel />);
    expect(screen.getByTestId('interface-zoom-level').textContent).toBe('100%');
    fireEvent.click(screen.getByTestId('interface-zoom-in'));
    fireEvent.click(screen.getByTestId('interface-zoom-in'));
    expect(screen.getByTestId('interface-zoom-level').textContent).toBe('120%');
    expect(localStorage.getItem(UI_SCALE_STORAGE_KEY)).toBe('1.2');
    expect(document.documentElement.style.getPropertyValue('--agent-ui-scale')).toBe('1.2');
    fireEvent.click(screen.getByTestId('interface-zoom-reset'));
    expect(screen.getByTestId('interface-zoom-level').textContent).toBe('100%');
    expect(localStorage.getItem(UI_SCALE_STORAGE_KEY)).toBeNull();
    expect(document.documentElement.style.getPropertyValue('--agent-ui-scale')).toBe('');
  });

  it('disables the ends of the document scale', () => {
    localStorage.setItem(UI_SCALE_STORAGE_KEY, '2');
    render(<AppearanceSettingsPanel />);
    expect(screen.getByTestId('interface-zoom-level').textContent).toBe('200%');
    expect(screen.getByTestId('interface-zoom-in')).toHaveProperty('disabled', true);
    cleanup();
    localStorage.setItem(UI_SCALE_STORAGE_KEY, '0.8');
    render(<AppearanceSettingsPanel />);
    expect(screen.getByTestId('interface-zoom-level').textContent).toBe('80%');
    expect(screen.getByTestId('interface-zoom-out')).toHaveProperty('disabled', true);
  });

  it('steps desktop zoom and disables the ends', async () => {
    const setZoom = vi.fn(async (scale: number) => scale);
    const listeners = new Set<(payload: { scale: number }) => void>();
    vi.spyOn(hostBridge, 'getHostBridge').mockReturnValue({
      getZoom: async () => 1.2,
      setZoom,
      onZoomChanged: (callback: (payload: { scale: number }) => void) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    } as unknown as HostBridge);
    render(<AppearanceSettingsPanel />);
    expect((await screen.findByTestId('interface-zoom-level')).textContent).toBe('120%');
    fireEvent.click(screen.getByTestId('interface-zoom-in'));
    fireEvent.click(screen.getByTestId('interface-zoom-in'));
    fireEvent.click(screen.getByTestId('interface-zoom-in'));
    expect(setZoom.mock.calls.map((call) => call[0])).toEqual([1.3, 1.4, 1.5]);
    expect(screen.getByTestId('interface-zoom-level').textContent).toBe('150%');
    fireEvent.click(screen.getByTestId('interface-zoom-reset'));
    expect(setZoom).toHaveBeenLastCalledWith(1);
    expect(screen.getByTestId('interface-zoom-level').textContent).toBe('100%');
    expect(listeners.size).toBe(1);
    act(() => {
      for (const listener of listeners) listener({ scale: 2 });
    });
    expect(screen.getByTestId('interface-zoom-level').textContent).toBe('200%');
    expect(screen.getByTestId('interface-zoom-in')).toHaveProperty('disabled', true);
    expect(screen.getByTestId('interface-zoom-out')).toHaveProperty('disabled', false);
    act(() => {
      for (const listener of listeners) listener({ scale: 0.8 });
    });
    expect(screen.getByTestId('interface-zoom-level').textContent).toBe('80%');
    expect(screen.getByTestId('interface-zoom-out')).toHaveProperty('disabled', true);
    expect(screen.getByTestId('interface-zoom-in')).toHaveProperty('disabled', false);
    expect(document.documentElement.style.getPropertyValue('--agent-ui-scale')).toBe('');
  });
});

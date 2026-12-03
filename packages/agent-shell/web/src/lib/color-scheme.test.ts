import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installAppearancePreferences } from './appearance-preferences';
import {
  applyColorScheme,
  COLOR_SCHEME_STORAGE_KEY,
  persistColorScheme,
  readColorScheme,
} from './color-scheme';

const here = dirname(fileURLToPath(import.meta.url));
let uninstall: () => void = () => undefined;

afterEach(() => {
  uninstall();
  uninstall = () => undefined;
  localStorage.removeItem(COLOR_SCHEME_STORAGE_KEY);
  document.documentElement.classList.remove('dark');
  document.documentElement.style.colorScheme = '';
  vi.unstubAllGlobals();
});

describe('color scheme', () => {
  it('defaults to light and ignores unknown stored values', () => {
    expect(readColorScheme()).toBe('light');
    localStorage.setItem(COLOR_SCHEME_STORAGE_KEY, 'sepia');
    expect(readColorScheme()).toBe('light');
  });

  it('adds .dark for an explicit dark choice and for a dark system', () => {
    persistColorScheme('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe('dark');

    const media = {
      matches: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    vi.stubGlobal('matchMedia', () => media);
    applyColorScheme('system');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    media.matches = false;
    applyColorScheme('system');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    applyColorScheme('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('follows a later system change only while the choice is system', () => {
    const listeners = new Set<() => void>();
    const media = {
      matches: false,
      addEventListener: (_type: string, listener: () => void) => {
        listeners.add(listener);
      },
      removeEventListener: () => undefined,
    };
    vi.stubGlobal('matchMedia', () => media);
    localStorage.setItem(COLOR_SCHEME_STORAGE_KEY, 'system');
    uninstall = installAppearancePreferences();
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    media.matches = true;
    for (const listener of listeners) listener();
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    persistColorScheme('light');
    media.matches = true;
    for (const listener of listeners) listener();
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('defines dark canvas tokens for the .dark class', () => {
    const css = readFileSync(resolve(here, '../styles/index.css'), 'utf8');
    const html = readFileSync(resolve(here, '../../app/index.html'), 'utf8');
    expect(css).toContain('--color-agent-canvas: hsl(240 10% 3.9%);');
    expect(css).toContain('--color-agent-foreground: hsl(0 0% 98%);');
    expect(html).toContain(COLOR_SCHEME_STORAGE_KEY);
  });
});

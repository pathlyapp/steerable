import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as hostBridge from '@/lib/host-bridge';
import type { HostBridge } from '@/lib/host-bridge';
import {
  applyUiScale,
  persistUiScale,
  readUiScale,
  snapUiScale,
  stepUiScale,
  syncDocumentUiScale,
  UI_SCALE_STORAGE_KEY,
} from './ui-scale';

const here = dirname(fileURLToPath(import.meta.url));

afterEach(() => {
  localStorage.removeItem(UI_SCALE_STORAGE_KEY);
  document.documentElement.style.removeProperty('--agent-ui-scale');
  vi.restoreAllMocks();
});

describe('ui scale', () => {
  it('snaps to a 10% step inside 80%–200%', () => {
    expect(snapUiScale(Number.NaN)).toBe(1);
    expect(snapUiScale(Number.POSITIVE_INFINITY)).toBe(1);
    expect(snapUiScale(0.5)).toBe(0.8);
    expect(snapUiScale(1.24)).toBe(1.2);
    expect(snapUiScale(1.25)).toBe(1.3);
    expect(snapUiScale(3)).toBe(2);
    expect(stepUiScale(1.2, 1)).toBe(1.3);
    expect(stepUiScale(0.8, -1)).toBe(0.8);
    expect(stepUiScale(2, 1)).toBe(2);
  });

  it('persists the document scale and clears 100%', () => {
    expect(persistUiScale(1.2)).toBe(1.2);
    expect(readUiScale()).toBe(1.2);
    expect(document.documentElement.style.getPropertyValue('--agent-ui-scale')).toBe('1.2');
    persistUiScale(1);
    expect(localStorage.getItem(UI_SCALE_STORAGE_KEY)).toBeNull();
    expect(document.documentElement.style.getPropertyValue('--agent-ui-scale')).toBe('');
  });

  it('does not stack document zoom on top of host zoom', () => {
    localStorage.setItem(UI_SCALE_STORAGE_KEY, '1.4');
    applyUiScale(1.4);
    vi.spyOn(hostBridge, 'getHostBridge').mockReturnValue({
      getZoom: async () => 1,
    } as unknown as HostBridge);
    syncDocumentUiScale();
    expect(document.documentElement.style.getPropertyValue('--agent-ui-scale')).toBe('');
    expect(persistUiScale(1.5)).toBe(1.5);
    expect(document.documentElement.style.getPropertyValue('--agent-ui-scale')).toBe('');
  });

  it('scales the root with zoom and uses a 110% root rem baseline', () => {
    const css = readFileSync(resolve(here, '../styles/index.css'), 'utf8');
    const html = readFileSync(resolve(here, '../../app/index.html'), 'utf8');
    expect(css).toContain('font-size: 110%;');
    expect(css).toContain('font-size: 0.75rem;');
    expect(css).toContain('zoom: var(--agent-ui-scale, 1);');
    expect(html).toContain(UI_SCALE_STORAGE_KEY);
    expect(html).toContain('--agent-ui-scale');
  });
});

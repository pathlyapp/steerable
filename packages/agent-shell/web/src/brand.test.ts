import { describe, expect, it, vi } from 'vitest';
import { LOCAL_ASSISTANT_AGENT_ID, pickDefaultAgentId } from './brand';

describe('pickDefaultAgentId', () => {
  const catalog = [
    { id: LOCAL_ASSISTANT_AGENT_ID },
    { id: 'data-analyst' },
    { id: 'all-round-assistant' },
  ];

  it('returns null when the catalog is empty', () => {
    expect(pickDefaultAgentId([])).toBeNull();
  });

  it('prefers the build-time default (shell: 电脑操作员) even when it is not first', () => {
    expect(pickDefaultAgentId(catalog)).toBe(LOCAL_ASSISTANT_AGENT_ID);
  });

  it('falls back to the first visible agent when the build default is absent', () => {
    expect(pickDefaultAgentId([{ id: 'writer' }, { id: 'reader' }])).toBe('writer');
  });
});

describe('brand dark-mode logo resolution', () => {
  it('provides a dedicated dark wordmark for the neutral shell by default', async () => {
    vi.resetModules();
    const brand = await import('./brand');
    const light = brand.getBrandLogoUrl(false);
    const dark = brand.getBrandLogoUrl(true);
    expect(light).not.toBe(dark);
    expect(dark).toBe(brand.getBrandLogoDarkUrl());
  });

  it('reuses a product logo in dark mode unless a dark logo is registered', async () => {
    vi.resetModules();
    const brand = await import('./brand');
    brand.setBrandLogoUrl('product://logo.png');
    expect(brand.getBrandLogoUrl(false)).toBe('product://logo.png');
    expect(brand.getBrandLogoUrl(true)).toBe('product://logo.png');

    brand.setBrandLogoDarkUrl('product://logo-dark.png');
    expect(brand.getBrandLogoUrl(true)).toBe('product://logo-dark.png');
    expect(brand.getBrandLockupUrl(true)).toBe('product://logo-dark.png');
  });
});

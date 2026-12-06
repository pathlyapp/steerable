import { describe, expect, it } from 'vitest';
import {
  buildSettingsNavEntries,
  filterSettingsEntries,
  groupSettingsNavEntries,
  resolveSettingsRoute,
} from './settings-registry';

const ALL_IDS = [
  'general',
  'cli',
  'llm',
  'agents',
  'skills',
  'mcp',
  'web-search',
  'memory',
  'browser',
  'usage',
  'security',
  'portable',
  'about',
];

describe('resolveSettingsRoute', () => {
  it('defaults to general when no query params are present', () => {
    expect(resolveSettingsRoute(new URLSearchParams(), ALL_IDS)).toEqual({
      tabId: 'general',
      anchorId: null,
    });
  });

  it('resolves ?section=plugins to the first available capability tab', () => {
    expect(resolveSettingsRoute(new URLSearchParams('section=plugins'), ALL_IDS)).toEqual({
      tabId: 'agents',
      anchorId: null,
    });
    expect(
      resolveSettingsRoute(
        new URLSearchParams('section=plugins'),
        ALL_IDS.filter((id) => id !== 'agents'),
      ),
    ).toEqual({
      tabId: 'skills',
      anchorId: null,
    });
  });

  it('supports both ?tab=<id> and legacy ?section=plugins&tab=<id> / ?section=<id>', () => {
    expect(
      resolveSettingsRoute(new URLSearchParams('section=plugins&tab=mcp'), ALL_IDS),
    ).toEqual({ tabId: 'mcp', anchorId: null });
    expect(resolveSettingsRoute(new URLSearchParams('section=skills'), ALL_IDS)).toEqual({
      tabId: 'skills',
      anchorId: null,
    });
    expect(resolveSettingsRoute(new URLSearchParams('section=llm'), ALL_IDS)).toEqual({
      tabId: 'llm',
      anchorId: null,
    });
    expect(resolveSettingsRoute(new URLSearchParams('tab=browser'), ALL_IDS)).toEqual({
      tabId: 'browser',
      anchorId: null,
    });
  });

  it('redirects consolidated legacy sections to their merged parent page and anchor', () => {
    expect(resolveSettingsRoute(new URLSearchParams('section=orchestration'), ALL_IDS)).toEqual({
      tabId: 'general',
      anchorId: 'orchestration',
    });
    expect(resolveSettingsRoute(new URLSearchParams('section=diagnose'), ALL_IDS)).toEqual({
      tabId: 'usage',
      anchorId: 'diagnose',
    });
    expect(resolveSettingsRoute(new URLSearchParams('section=telemetry'), ALL_IDS)).toEqual({
      tabId: 'security',
      anchorId: 'telemetry',
    });
    expect(resolveSettingsRoute(new URLSearchParams('section=update'), ALL_IDS)).toEqual({
      tabId: 'about',
      anchorId: null,
    });
  });

  it('falls back safely to general on unknown params', () => {
    expect(resolveSettingsRoute(new URLSearchParams('tab=nonexistent'), ALL_IDS)).toEqual({
      tabId: 'general',
      anchorId: null,
    });
  });
});

describe('buildSettingsNavEntries & filterSettingsEntries', () => {
  it('places pack panels into their declared group without duplicating web-search', () => {
    const entries = buildSettingsNavEntries({
      releaseVersion: '0.2.2',
      packPanels: [
        { panelId: 'cli', title: 'Command line', group: 'app', Component: () => null },
        { panelId: 'browser', title: 'Browser', keywords: ['CDP'], Component: () => null },
      ],
    });

    const webSearchCount = entries.filter((e) => e.id === 'web-search').length;
    expect(webSearchCount).toBe(1);

    const groups = groupSettingsNavEntries(entries);
    expect(groups.map((g) => g.group)).toEqual(['app', 'capabilities', 'data-security']);
    expect(groups[0]?.items.map((i) => i.id)).toEqual(['general', 'cli']);
    expect(groups[1]?.items.map((i) => i.id)).toContain('browser');
    expect(entries.find((e) => e.id === 'about')?.badge).toBe('v0.2.2');
  });

  it('filters entries by title, description, and keywords with match hints', () => {
    const entries = buildSettingsNavEntries({
      packPanels: [
        { panelId: 'browser', title: 'Browser', keywords: ['CDP'], Component: () => null },
      ],
    });

    const mcpHits = filterSettingsEntries(entries, 'stdio');
    expect(mcpHits.map((e) => e.id)).toEqual(['plugins']);
    expect(mcpHits[0]?.matchHint).toBe('stdio');

    const cdpHits = filterSettingsEntries(entries, 'cdp');
    expect(cdpHits.map((e) => e.id)).toEqual(['browser']);

    expect(filterSettingsEntries(entries, 'zzzz-no-match')).toEqual([]);
  });
});

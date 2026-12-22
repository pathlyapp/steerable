/**
 * Visual regression for every Storybook component story.
 *
 * Strategy:
 *   1. Fetch `index.json` from the served Storybook build to enumerate the
 *      complete set of stories (including any future ones — the suite stays
 *      in sync without manual edits).
 *   2. Filter to runnable stories (`type === 'story'`) and skip MDX docs.
 *   3. Open each story in the iframe at `?id=<storyId>&viewMode=story`,
 *      wait for fonts + the story root, and take a viewport snapshot.
 *
 * Snapshots are deterministic across CI / local because we disable animations
 * and set a fixed viewport in playwright.config.ts.
 */
import { expect, test } from '@playwright/test';

interface StoryIndexEntry {
  id: string;
  title: string;
  name: string;
  type: 'story' | 'docs';
  importPath: string;
  tags?: string[];
}

interface StoryIndex {
  v: number;
  entries: Record<string, StoryIndexEntry>;
}

async function loadStoryIndex(baseURL: string): Promise<StoryIndexEntry[]> {
  const res = await fetch(`${baseURL}/index.json`);
  if (!res.ok) {
    throw new Error(
      `Failed to fetch Storybook index at ${baseURL}/index.json: ${res.status}`,
    );
  }
  const json = (await res.json()) as StoryIndex;
  return Object.values(json.entries).filter((e) => e.type === 'story');
}

const BASE = process.env.STORYBOOK_URL ?? 'http://127.0.0.1:6006';

const stories = (await loadStoryIndex(BASE)).filter(
  (story) =>
    !story.tags?.includes('mdx-docs') &&
    // The interactive ChatPanel relies on user input and would snapshot the
    // same idle state as `WithMessages`.
    story.id !== 'components-chatpanel--interactive',
);

if (stories.length === 0) {
  throw new Error('No stories found — did Storybook build fail?');
}

test.describe('@steerable/agent-ui visual regression', () => {
  for (const story of stories) {
    test(story.id, async ({ page }) => {
      const url = `${BASE}/iframe.html?id=${story.id}&viewMode=story`;
      await page.goto(url, { waitUntil: 'load' });
      // Wait until Storybook finishes preparing the story (`body.sb-show-main`)
      // and React mounts at least one child inside `#storybook-root`.
      await page.waitForSelector('body.sb-show-main #storybook-root > *', {
        state: 'attached',
      });
      await page.evaluate(() => document.fonts?.ready);

      await expect(page).toHaveScreenshot(`${story.id}.png`, {
        fullPage: false,
      });
    });
  }
});

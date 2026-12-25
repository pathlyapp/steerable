import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  buildWatchaTitle,
  cleanSteerableWatchaMarkdown,
  extractChangelogSection,
  extractDocPlainText,
  findExistingVersionLaunch,
  localizeSteerableWatchaNotes,
  markdownToWatchaDoc,
  needsChineseTranslation,
  publishWatchaRelease,
} from './watcha-release.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'steerable-watcha-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sampleChangelog = `# Changelog

## [Unreleased]

## [0.14.31](https://github.com/pathlyapp/steerable/compare/v0.14.30...v0.14.31) - 2026-12-17

### Added

- **runtime:** Forward OpenCode session identifiers.
- **docs:** Add Chinese mobile QR funnel and Feishu lead worker.
- **release:** Sync Chinese Steerable release notes to Watcha.

### Changed

- Update homepage product marks and links.

### Fixed

- **runtime:** Expose model catalog status and reload through the TypeScript runtime.
- **runtime:** Declare the Python \`generate_image\` tool presentation, matching the desktop host.
- **shell:** Allow the platform-specific window builder mutability during Linux release checks.
`;

test('cleanSteerableWatchaMarkdown strips marketing funnel and homepage link noise while translating headings', () => {
  const section = extractChangelogSection(sampleChangelog, '0.14.31');
  const cleaned = cleanSteerableWatchaMarkdown(section, { version: '0.14.31' });

  assert.match(cleaned, /### 新增功能/);
  assert.match(cleaned, /### 问题修复/);
  assert.ok(cleaned.includes('Forward OpenCode session identifiers.'));
  assert.ok(cleaned.includes('generate_image'));
  assert.ok(!cleaned.includes('Feishu lead'));
  assert.ok(!cleaned.includes('mobile QR funnel'));
  assert.ok(!cleaned.includes('homepage product marks'));
  assert.ok(!cleaned.includes('Watcha'));
  assert.ok(!cleaned.includes('Linux release checks'));
});

test('localizeSteerableWatchaNotes translates English framework bullets into Chinese via LLM', async (t) => {
  const cwd = makeTempDir(t);
  const raw = [
    '### Added',
    '- **runtime:** Forward OpenCode session identifiers.',
    '### Fixed',
    '- **runtime:** Expose model catalog status and reload through the TypeScript runtime.',
  ].join('\n');

  assert.equal(needsChineseTranslation(cleanSteerableWatchaMarkdown(raw)), true);

  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: [
                '### 新增功能',
                '- **运行时（Runtime）**：支持透传 `OpenCode` 会话标识符。',
                '',
                '### 问题修复',
                '- **运行时（Runtime）**：在 TypeScript 运行时中开放模型目录状态查询与热重载接口。',
              ].join('\n'),
            },
          },
        ],
      }),
      { status: 200 },
    );

  const localized = await localizeSteerableWatchaNotes({
    markdown: raw,
    version: '0.14.31',
    cwd,
    env: { CHANGELOG_LLM_API_KEY: 'sk-test' },
    fetchImpl: mockFetch,
  });

  assert.equal(localized.translatedByLlm, true);
  assert.ok(localized.markdown.includes('支持透传 `OpenCode` 会话标识符'));
  assert.equal(needsChineseTranslation(localized.markdown), false);
});

test('buildWatchaTitle, findExistingVersionLaunch, and publishWatchaRelease work end-to-end for product 4394', async (t) => {
  assert.equal(buildWatchaTitle({ version: '0.14.31' }), 'Steerable v0.14.31');
  assert.ok(buildWatchaTitle({ version: '0.14.31' }).length <= 20);

  const launches = [{ id: 55, title: 'Steerable v0.14.31', create_at: '2026-12-17T10:00:00Z' }];
  assert.equal(findExistingVersionLaunch(launches, { version: '0.14.3', title: 'Steerable v0.14.3' }), null);
  assert.equal(findExistingVersionLaunch(launches, { version: '0.14.31', title: 'v0.14.31' })?.id, 55);

  const doc = markdownToWatchaDoc('### 新增功能\n- **Runtime**：支持 `generate_image` 工具声明。');
  assert.match(extractDocPlainText(doc), /支持 generate_image 工具声明/);

  const cwd = makeTempDir(t);
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ version: '0.14.31' }));
  writeFileSync(path.join(cwd, 'CHANGELOG.md'), sampleChangelog);

  const preview = await publishWatchaRelease({ cwd, dryRun: true, noLlm: true, env: {} });
  assert.equal(preview.status, 'dry_run');
  assert.equal(preview.title, 'Steerable v0.14.31');
  assert.equal(preview.productId, 4394);
  assert.ok(!preview.markdown.includes('Feishu lead'));
  assert.ok(preview.markdown.includes('steerable_ai'));
  assert.equal(preview.markdown.split('steerable_ai').length - 1, 1);
  assert.match(extractDocPlainText(preview.descriptionDoc), /steerable_ai/);
});

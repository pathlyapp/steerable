import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { computeInlineDiffSpans, parseUnifiedDiff, UnifiedDiff } from './UnifiedDiff';

afterEach(cleanup);

const SAMPLE_DIFF = [
  'diff --git a/src/config.ts b/src/config.ts',
  'index 1111111..2222222 100644',
  '--- a/src/config.ts',
  '+++ b/src/config.ts',
  '@@ -10,3 +10,4 @@ export const defaults = {',
  '   host: "127.0.0.1",',
  '-  timeout: 3000,',
  '+  timeout: 5000,',
  '+  retries: 2,',
  ' };',
].join('\n');

describe('UnifiedDiff', () => {
  it('strips git file header noise, renders dual line numbers, and keeps +/- signs out of selectable code cells', () => {
    const { container } = render(<UnifiedDiff diff={SAMPLE_DIFF} />);

    expect(container.textContent).not.toContain('diff --git');
    expect(container.textContent).not.toContain('--- a/src/config.ts');
    expect(container.textContent).not.toContain('+++ b/src/config.ts');
    expect(screen.getByText(/@@ -10,3 \+10,4 @@/)).toBeTruthy();

    const oldLine11 = container.querySelector('[data-diff-old-line="11"]');
    const newLine11 = container.querySelector('[data-diff-new-line="11"]');
    expect(oldLine11?.className).toContain('select-none');
    expect(newLine11?.className).toContain('select-none');

    const signCells = Array.from(container.querySelectorAll('[data-diff-sign]'));
    expect(signCells.length).toBeGreaterThan(0);
    for (const signCell of signCells) {
      expect(signCell.className).toContain('select-none');
    }

    const codeCells = Array.from(container.querySelectorAll('[data-diff-code]'));
    const codeTexts = codeCells.map((el) => el.textContent);
    expect(codeTexts).toEqual([
      '  host: "127.0.0.1",',
      '  timeout: 3000,',
      '  timeout: 5000,',
      '  retries: 2,',
      '};',
    ]);
    for (const text of codeTexts) {
      expect(text?.startsWith('+')).toBe(false);
      expect(text?.startsWith('-')).toBe(false);
    }
  });

  it('computes word-level inline highlights for paired removed/added lines', () => {
    const pairedDiff = [
      '@@ -4,1 +4,1 @@',
      '-const timeout = 3000;',
      '+const timeout = 5000;',
    ].join('\n');

    const { container } = render(<UnifiedDiff diff={pairedDiff} wrap />);
    const inlineHighlights = Array.from(container.querySelectorAll('[data-diff-inline-change]')).map(
      (el) => el.textContent,
    );
    expect(inlineHighlights).toEqual(['3000', '5000']);

    const codeCell = container.querySelector('[data-diff-code]');
    expect(codeCell?.className).toContain('whitespace-pre-wrap');

    const spans = computeInlineDiffSpans('return a + b;', 'return a * b;');
    expect(spans.oldSpans.find((s) => s.changed)?.text.trim()).toBe('+');
    expect(spans.newSpans.find((s) => s.changed)?.text.trim()).toBe('*');

    const parsed = parseUnifiedDiff(pairedDiff);
    expect(parsed).toHaveLength(3);
  });
});

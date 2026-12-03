/**
 * UnifiedDiff — render a unified diff string with dual-column line numbers,
 * non-selectable `+/-` sign column (so selecting and copying code never leaks
 * leading diff markers), and word-level inline modification highlights on
 * paired `-` / `+` lines.
 */

export interface DiffSpan {
  text: string;
  changed: boolean;
}

export type ParsedDiffRow =
  | {
      kind: 'hunk';
      header: string;
    }
  | {
      kind: 'meta';
      text: string;
    }
  | {
      kind: 'context' | 'del' | 'add';
      oldLine: number | null;
      newLine: number | null;
      sign: ' ' | '-' | '+';
      code: string;
      spans?: DiffSpan[];
    };

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/;
const TOKEN_RE = /\w+|[^\w\s]+|\s+/g;
const MAX_INLINE_DIFF_LINE_LENGTH = 400;

/**
 * Compute inline word-level diff spans between a paired removed line and added
 * line by stripping shared prefix and suffix tokens.
 */
export function computeInlineDiffSpans(
  oldCode: string,
  newCode: string,
): { oldSpans: DiffSpan[]; newSpans: DiffSpan[] } {
  if (
    oldCode === newCode ||
    oldCode.length > MAX_INLINE_DIFF_LINE_LENGTH ||
    newCode.length > MAX_INLINE_DIFF_LINE_LENGTH
  ) {
    return {
      oldSpans: [{ text: oldCode, changed: false }],
      newSpans: [{ text: newCode, changed: false }],
    };
  }

  const oldTokens = oldCode.match(TOKEN_RE) ?? [oldCode];
  const newTokens = newCode.match(TOKEN_RE) ?? [newCode];

  let prefix = 0;
  const minLen = Math.min(oldTokens.length, newTokens.length);
  while (prefix < minLen && oldTokens[prefix] === newTokens[prefix]) {
    prefix += 1;
  }

  let oldEnd = oldTokens.length;
  let newEnd = newTokens.length;
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    oldTokens[oldEnd - 1] === newTokens[newEnd - 1]
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  // If neither prefix nor suffix matched and lines are completely unrelated,
  // avoid painting the entire line with nested highlight noise.
  if (prefix === 0 && oldEnd === oldTokens.length && newEnd === newTokens.length) {
    return {
      oldSpans: [{ text: oldCode, changed: true }],
      newSpans: [{ text: newCode, changed: true }],
    };
  }

  const buildSpans = (tokens: string[], midEnd: number): DiffSpan[] => {
    const out: DiffSpan[] = [];
    if (prefix > 0) {
      out.push({ text: tokens.slice(0, prefix).join(''), changed: false });
    }
    if (midEnd > prefix) {
      out.push({ text: tokens.slice(prefix, midEnd).join(''), changed: true });
    }
    if (midEnd < tokens.length) {
      out.push({ text: tokens.slice(midEnd).join(''), changed: false });
    }
    return out.length > 0 ? out : [{ text: '', changed: false }];
  };

  return {
    oldSpans: buildSpans(oldTokens, oldEnd),
    newSpans: buildSpans(newTokens, newEnd),
  };
}

export function parseUnifiedDiff(diff: string): ParsedDiffRow[] {
  const rawLines = diff.replace(/\r\n/g, '\n').split('\n');
  // Trim trailing empty split artifact when diff ends with newline.
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const rows: ParsedDiffRow[] = [];
  let oldLine = 1;
  let newLine = 1;
  let seenHunk = false;

  for (const line of rawLines) {
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ')
    ) {
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1], 10);
      newLine = Number.parseInt(hunkMatch[2], 10);
      seenHunk = true;
      rows.push({ kind: 'hunk', header: line });
      continue;
    }

    if (line.startsWith('\\ No newline at end of file')) {
      rows.push({ kind: 'meta', text: line });
      continue;
    }

    if (line.startsWith('+')) {
      rows.push({
        kind: 'add',
        oldLine: null,
        newLine: seenHunk ? newLine : null,
        sign: '+',
        code: line.slice(1),
      });
      if (seenHunk) newLine += 1;
      continue;
    }

    if (line.startsWith('-')) {
      rows.push({
        kind: 'del',
        oldLine: seenHunk ? oldLine : null,
        newLine: null,
        sign: '-',
        code: line.slice(1),
      });
      if (seenHunk) oldLine += 1;
      continue;
    }

    const contextCode = line.startsWith(' ') ? line.slice(1) : line;
    rows.push({
      kind: 'context',
      oldLine: seenHunk ? oldLine : null,
      newLine: seenHunk ? newLine : null,
      sign: ' ',
      code: contextCode,
    });
    if (seenHunk) {
      oldLine += 1;
      newLine += 1;
    }
  }

  // Pair contiguous `del` blocks followed immediately by an equal-sized `add`
  // block for word-level inline diff highlighting.
  let i = 0;
  while (i < rows.length) {
    if (rows[i]?.kind !== 'del') {
      i += 1;
      continue;
    }
    const delStart = i;
    while (i < rows.length && rows[i]?.kind === 'del') {
      i += 1;
    }
    const delEnd = i;
    const addStart = i;
    while (i < rows.length && rows[i]?.kind === 'add') {
      i += 1;
    }
    const addEnd = i;
    const delCount = delEnd - delStart;
    const addCount = addEnd - addStart;
    if (delCount > 0 && delCount === addCount) {
      for (let k = 0; k < delCount; k += 1) {
        const delRow = rows[delStart + k];
        const addRow = rows[addStart + k];
        if (delRow?.kind === 'del' && addRow?.kind === 'add') {
          const { oldSpans, newSpans } = computeInlineDiffSpans(delRow.code, addRow.code);
          delRow.spans = oldSpans;
          addRow.spans = newSpans;
        }
      }
    }
  }

  return rows;
}

export function UnifiedDiff({
  diff,
  wrap = false,
}: {
  diff: string;
  wrap?: boolean;
}) {
  const rows = parseUnifiedDiff(diff);

  return (
    <div
      className={`rounded border border-agent-border/60 bg-agent-muted/30 font-mono text-[0.6875rem] leading-[1.55] ${
        wrap ? 'overflow-x-hidden' : 'overflow-x-auto'
      }`}
      data-testid="unified-diff"
    >
      <table className={`border-collapse ${wrap ? 'w-full table-fixed' : 'min-w-full w-max'}`}>
        <tbody>
          {rows.map((row, i) => {
            if (row.kind === 'hunk') {
              return (
                <tr key={i} className="bg-sky-500/[0.07] text-agent-muted-foreground">
                  <td
                    colSpan={4}
                    className="select-none border-y border-agent-border/50 px-2.5 py-0.5 text-[0.625rem]"
                    data-diff-hunk=""
                  >
                    {row.header}
                  </td>
                </tr>
              );
            }

            if (row.kind === 'meta') {
              return (
                <tr key={i} className="text-agent-muted-foreground/80">
                  <td colSpan={4} className="select-none px-2.5 py-0.5 italic text-[0.625rem]">
                    {row.text}
                  </td>
                </tr>
              );
            }

            const rowTone =
              row.kind === 'add'
                ? 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                : row.kind === 'del'
                  ? 'bg-rose-500/10 text-rose-800 dark:text-rose-300'
                  : 'text-agent-foreground';

            const gutterTone =
              row.kind === 'add'
                ? 'bg-emerald-500/15 text-emerald-700/80 dark:text-emerald-400/80'
                : row.kind === 'del'
                  ? 'bg-rose-500/15 text-rose-700/80 dark:text-rose-400/80'
                  : 'text-agent-muted-foreground/65';

            const inlineChangedTone =
              row.kind === 'add'
                ? 'rounded-[2px] bg-emerald-500/25 dark:bg-emerald-400/25'
                : 'rounded-[2px] bg-rose-500/25 dark:bg-rose-400/25';

            return (
              <tr key={i} className={rowTone} data-diff-line={row.kind}>
                <td
                  className={`w-9 select-none px-1.5 text-right align-top tabular-nums ${gutterTone}`}
                  data-diff-old-line={row.oldLine ?? ''}
                >
                  {row.oldLine ?? ''}
                </td>
                <td
                  className={`w-9 select-none border-r border-agent-border/40 px-1.5 text-right align-top tabular-nums ${gutterTone}`}
                  data-diff-new-line={row.newLine ?? ''}
                >
                  {row.newLine ?? ''}
                </td>
                <td
                  className={`w-5 select-none px-1 text-center align-top ${gutterTone}`}
                  aria-hidden="true"
                  data-diff-sign={row.sign.trim() || 'context'}
                >
                  {row.sign}
                </td>
                <td
                  className={`select-text px-2 align-top ${
                    wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'
                  }`}
                  data-diff-code=""
                >
                  {row.code === '' ? (
                    '\u200b'
                  ) : row.spans ? (
                    row.spans.map((span, idx) =>
                      span.changed ? (
                        <span key={idx} className={inlineChangedTone} data-diff-inline-change="">
                          {span.text}
                        </span>
                      ) : (
                        <span key={idx}>{span.text}</span>
                      ),
                    )
                  ) : (
                    row.code
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default UnifiedDiff;

import { describe, expect, it } from 'vitest';
import {
  classifyShellCommand,
  extractFileChangePreview,
  extractSkillInvocation,
  isBenignSearchNoMatch,
  parseTerminalExecution,
  truncateOutputMiddle,
} from '../src/index.js';

describe('classifyShellCommand (T-CMD-01..03)', () => {
  it('T-CMD-01 unwraps login shells and classifies read-only list / read / skill / search commands', () => {
    expect(
      classifyShellCommand("/bin/zsh -lc 'ls -la ~/Desktop ~/Documents 2>&1 | head -60'"),
    ).toEqual({
      kind: 'list',
      paths: ['~/Desktop', '~/Documents'],
      rawCommand: "/bin/zsh -lc 'ls -la ~/Desktop ~/Documents 2>&1 | head -60'",
    });

    expect(classifyShellCommand('lsd -la')).toEqual({
      kind: 'list',
      paths: ['.'],
      rawCommand: 'lsd -la',
    });

    expect(classifyShellCommand('cat ~/.steer/skills/ppt-master/SKILL.md')).toEqual({
      kind: 'skill',
      skillName: 'ppt-master',
      path: '~/.steer/skills/ppt-master/SKILL.md',
      rawCommand: 'cat ~/.steer/skills/ppt-master/SKILL.md',
    });

    expect(classifyShellCommand("sed -n '10,40p' src/app.ts")).toEqual({
      kind: 'read',
      files: ['src/app.ts'],
      rawCommand: "sed -n '10,40p' src/app.ts",
    });

    expect(classifyShellCommand('cd packages/core && rg -n TurnProcessTimeline src/components')).toEqual({
      kind: 'search',
      query: 'TurnProcessTimeline',
      path: 'packages/core/src/components',
      rawCommand: 'cd packages/core && rg -n TurnProcessTimeline src/components',
    });

    expect(classifyShellCommand('find src -name "*.tsx"')).toEqual({
      kind: 'search',
      query: '*.tsx',
      path: 'src',
      rawCommand: 'find src -name "*.tsx"',
    });
  });

  it('T-CMD-02 safely falls back to run for loops, compound statements, redirections, and mutating flags', () => {
    const unsafeCommands = [
      'for d in a b; do echo "== $d"; ls -la "$d" 2>&1; done',
      'echo "== Documents"; ls -la ~/Documents 2>&1 | head -40',
      'cat a.txt > b.txt',
      'sed -i "" "s/foo/bar/" src/app.ts',
      'find /tmp -name "*.tmp" -delete',
      'fd -e log -x rm',
      'ls | tee out.txt',
      'rm -rf dist',
      'cat $(whoami)',
    ];
    for (const cmd of unsafeCommands) {
      expect(classifyShellCommand(cmd).kind, cmd).toBe('run');
    }
  });

  it('T-CMD-03 marks rg/grep exit 1 with empty stderr as benign no-match while keeping exit 2 failed', () => {
    const classified = classifyShellCommand('rg nonexistent src/');
    const exit1 = parseTerminalExecution({
      arguments: { command: 'rg nonexistent src/' },
      result: { success: false, data: { stdout: '', stderr: '', exitCode: 1 } },
    });
    expect(isBenignSearchNoMatch(classified, exit1)).toBe(true);

    const exit2 = parseTerminalExecution({
      arguments: { command: 'rg "[unclosed" src/' },
      result: { success: false, data: { stdout: '', stderr: 'regex parse error', exitCode: 2 } },
    });
    expect(isBenignSearchNoMatch(classified, exit2)).toBe(false);
  });
});

describe('extractFileChangePreview & extractSkillInvocation & truncateOutputMiddle', () => {
  it('T-RICH-02 unwraps JSON string diff envelopes and synthesizes full diff from arguments.edits when truncated', () => {
    const stringEnvelope = extractFileChangePreview({
      tool: 'local_edit_file',
      arguments: { path: 'src/x.ts' },
      result: JSON.stringify({
        success: true,
        data: {
          diff: '--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,2 +1,3 @@\n const x = 1;\n-const y = 2;\n+const y = 3;\n+const z = 4;',
        },
      }),
    });
    expect(stringEnvelope).toMatchObject({
      path: 'src/x.ts',
      addedLines: 2,
      removedLines: 1,
    });
    expect(stringEnvelope?.diff).toContain('+const z = 4;');

    const truncatedEnvelope = extractFileChangePreview({
      tool: 'local_edit_file',
      arguments: {
        path: 'src/x.ts',
        edits: [
          {
            oldText: 'const a = 1;\nconst keep = true;',
            newText: 'const a = 2;\nconst b = 3;\nconst keep = true;',
          },
        ],
      },
      result: '{"success":true,"data":{"diff":"--- a/src/x.ts\\n+++ b/src/x.ts\\n@@ -1,2…',
    });
    expect(truncatedEnvelope).toMatchObject({
      path: 'src/x.ts',
      addedLines: 2,
      removedLines: 1,
    });
    expect(truncatedEnvelope?.diff).toContain('-const a = 1;');
    expect(truncatedEnvelope?.diff).toContain('+const b = 3;');

    const writePreview = extractFileChangePreview({
      tool: 'local_write_file',
      arguments: { path: 'README.md', content: 'line1\nline2\nline3\n' },
      result: { success: true },
    });
    expect(writePreview).toMatchObject({
      path: 'README.md',
      isWrite: true,
      totalLines: 3,
    });
  });

  it('T-RICH-03 detects skill tool and SKILL.md reads', () => {
    expect(
      extractSkillInvocation({
        tool: 'local_read_file',
        arguments: { path: '/Users/demo/.steer/skills/word-master/SKILL.md' },
      }),
    ).toEqual({
      skillName: 'word-master',
      path: '/Users/demo/.steer/skills/word-master/SKILL.md',
    });

    expect(
      extractSkillInvocation({
        tool: 'skill',
        arguments: { name: 'ppt-master' },
      }),
    ).toEqual({
      skillName: 'ppt-master',
      path: null,
    });
  });

  it('T-OUT-01 truncates middle lines while preserving head and tail', () => {
    const lines = Array.from({ length: 30 }, (_, idx) => `line ${idx + 1}`).join('\n');
    const out = truncateOutputMiddle(lines, { headLines: 5, tailLines: 5, minTotalLines: 12 });
    expect(out.truncated).toBe(true);
    expect(out.totalLines).toBe(30);
    expect(out.omittedLines).toBe(20);
    expect(out.head).toBe('line 1\nline 2\nline 3\nline 4\nline 5');
    expect(out.tail).toBe('line 26\nline 27\nline 28\nline 29\nline 30');

    const short = truncateOutputMiddle('a\nb\nc\n');
    expect(short.truncated).toBe(false);
    expect(short.totalLines).toBe(3);
  });

  it('extracts snippet packages and recovers truncated file-change targetHint + error details', () => {
    const snippet = parseTerminalExecution({
      arguments: {
        language: 'python',
        code: 'import pptx\nprint(pptx.__version__)',
        pipPackages: ['python-pptx', 'Pillow'],
      },
    });
    expect(snippet.settled).toBe(false);
    expect(snippet.packages).toEqual(['python-pptx', 'Pillow']);

    const failedWrite = extractFileChangePreview({
      tool: 'local_write_file',
      arguments: {
        _steerable_invalid_arguments: {
          truncated: true,
          finishReason: 'length',
          rawLength: 28000,
          targetHint: 'slides/dufu_ppt.py',
        },
      },
      result: {
        success: false,
        error: 'tool_arguments_truncated',
        data: {
          message:
            "Tool call 'local_write_file' (target: 'slides/dufu_ppt.py') arguments were cut off mid-JSON.",
        },
      },
    });
    expect(failedWrite).toMatchObject({
      path: 'slides/dufu_ppt.py',
      isWrite: true,
      addedLines: 0,
      error:
        "tool_arguments_truncated: Tool call 'local_write_file' (target: 'slides/dufu_ppt.py') arguments were cut off mid-JSON.",
    });
  });
});

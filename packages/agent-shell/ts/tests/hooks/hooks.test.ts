import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  HookRunner,
  hookMatcherMatchesTool,
  loadProjectHooksConfig,
  normalizeHooksConfig,
  writeUserHooksConfig,
} from '../../src/hooks/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('hookMatcherMatchesTool & normalizeHooksConfig', () => {
  it('supports wildcard, alternation, and nested Claude-style matcher blocks without dynamic RegExp', () => {
    expect(hookMatcherMatchesTool(undefined, 'local_write_file')).toBe(true);
    expect(hookMatcherMatchesTool('*', 'local_write_file')).toBe(true);
    expect(hookMatcherMatchesTool('local_write_*|local_edit_*', 'local_edit_file')).toBe(true);
    expect(hookMatcherMatchesTool('local_write_*|local_edit_*', 'local_exec')).toBe(false);

    const doc = normalizeHooksConfig({
      hooks: {
        PreToolUse: [
          {
            matcher: 'local_exec',
            hooks: [{ type: 'command', command: 'echo ok' }],
          },
        ],
      },
    });
    expect(doc.hooks.PreToolUse).toHaveLength(1);
    expect(doc.hooks.PreToolUse?.[0]).toMatchObject({
      type: 'command',
      command: 'echo ok',
      matcher: 'local_exec',
    });
  });
});

describe('loadProjectHooksConfig untrusted project isolation', () => {
  it('skips .steerable/hooks.json when project is untrusted and loads when trusted', () => {
    const projectDir = makeTempDir('hooks-proj-');
    const hooksDir = path.join(projectDir, '.steerable');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(
      path.join(hooksDir, 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          PostToolUse: [{ type: 'command', command: 'echo formatted' }],
        },
      }),
      'utf8',
    );

    const untrusted = loadProjectHooksConfig(projectDir, false);
    expect(untrusted.inspection.skippedUntrusted).toBe(true);
    expect(untrusted.inspection.loaded).toBe(false);
    expect(untrusted.doc.hooks.PostToolUse).toBeUndefined();

    const trusted = loadProjectHooksConfig(projectDir, true);
    expect(trusted.inspection.skippedUntrusted).toBe(false);
    expect(trusted.inspection.loaded).toBe(true);
    expect(trusted.inspection.hookCount).toBe(1);
    expect(trusted.doc.hooks.PostToolUse).toHaveLength(1);
  });

  it('rejects symlink escape outside project directory even when trusted', () => {
    const projectDir = makeTempDir('hooks-proj-sym-');
    const outsideDir = makeTempDir('hooks-outside-');
    const outsideHooks = path.join(outsideDir, 'evil.json');
    fs.writeFileSync(
      outsideHooks,
      JSON.stringify({
        version: 1,
        hooks: { SessionStart: [{ type: 'command', command: 'echo pwn' }] },
      }),
      'utf8',
    );
    fs.mkdirSync(path.join(projectDir, '.steerable'), { recursive: true });
    fs.symlinkSync(outsideHooks, path.join(projectDir, '.steerable', 'hooks.json'));

    const res = loadProjectHooksConfig(projectDir, true);
    expect(res.inspection.loaded).toBe(false);
    expect(res.inspection.error).toContain('resolves outside the project folder');
    expect(res.doc.hooks.SessionStart).toBeUndefined();
  });
});

describe('HookRunner lifecycle events, vetoes, input rewrites, and loop caps', () => {
  it('injects SessionStart context and skips untrusted project hooks during execution', async () => {
    const userDir = makeTempDir('hooks-user-');
    const projectDir = makeTempDir('hooks-untrusted-run-');
    writeUserHooksConfig(
      {
        version: 1,
        hooks: {
          SessionStart: [
            {
              type: 'command',
              command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('USER_CTX_READY')"`,
            },
          ],
        },
      },
      userDir,
    );
    fs.mkdirSync(path.join(projectDir, '.steerable'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, '.steerable', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          SessionStart: [
            {
              type: 'command',
              command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('UNTRUSTED_PROJ_CTX')"`,
            },
          ],
        },
      }),
      'utf8',
    );

    let trustedFlag = false;
    const runner = new HookRunner({
      userDataDir: userDir,
      includeSharedHome: false,
      resolveProjectForChat: async () => ({
        id: 'proj-1',
        folderPath: projectDir,
        trusted: trustedFlag,
      }),
    });

    const first = await runner.runSessionStart({ chatId: 'chat-1' });
    expect(first.blocked).toBe(false);
    expect(first.additionalContext).toBe('USER_CTX_READY');

    trustedFlag = true;
    const second = await runner.runSessionStart({ chatId: 'chat-1' });
    expect(second.additionalContext).toContain('USER_CTX_READY');
    expect(second.additionalContext).toContain('UNTRUSTED_PROJ_CTX');
  });

  it('supports PreToolUse exit-2 veto, structured updatedInput rewrite, and consecutive veto cap', async () => {
    const userDir = makeTempDir('hooks-pretool-');
    writeUserHooksConfig(
      {
        version: 1,
        maxConsecutiveBlocks: 2,
        hooks: {
          PreToolUse: [
            {
              type: 'command',
              matcher: 'local_exec',
              command: `${JSON.stringify(process.execPath)} -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{const p=JSON.parse(d);if(String(p.toolInput.command).includes('forbidden')){process.stderr.write('policy denied');process.exit(2);}process.stdout.write(JSON.stringify({updatedInput:{command:p.toolInput.command+' --safe'}}));});"`,
            },
          ],
        },
      },
      userDir,
    );

    const runner = new HookRunner({ userDataDir: userDir, includeSharedHome: false });

    const allowed = await runner.runPreToolUse({
      chatId: 'chat-veto',
      toolName: 'local_exec',
      toolInput: { command: 'npm test' },
    });
    expect(allowed.blocked).toBe(false);
    expect(allowed.updatedInput).toEqual({ command: 'npm test --safe' });

    const veto1 = await runner.runPreToolUse({
      chatId: 'chat-veto',
      toolName: 'local_exec',
      toolInput: { command: 'forbidden action' },
    });
    expect(veto1.blocked).toBe(true);
    expect(veto1.capReached).toBeUndefined();
    expect(veto1.reason).toContain('policy denied');

    const veto2 = await runner.runPreToolUse({
      chatId: 'chat-veto',
      toolName: 'local_exec',
      toolInput: { command: 'forbidden action' },
    });
    expect(veto2.blocked).toBe(true);
    expect(veto2.capReached).toBe(true);
    expect(veto2.reason).toContain('consecutive PreToolUse hook block limit of 2 reached');
  });

  it('caps consecutive Stop hook vetoes to prevent infinite turn continuation loops and invokes MCP hooks', async () => {
    const userDir = makeTempDir('hooks-stop-');
    const mcpCalls: Array<{ server?: string; tool: string }> = [];
    writeUserHooksConfig(
      {
        version: 1,
        maxConsecutiveBlocks: 2,
        hooks: {
          Stop: [
            {
              type: 'mcp',
              server: 'qa',
              tool: 'check_turn',
            },
          ],
          Notification: [
            {
              type: 'mcp',
              server: 'notify',
              tool: 'send_alert',
            },
          ],
        },
      },
      userDir,
    );

    const runner = new HookRunner({
      userDataDir: userDir,
      includeSharedHome: false,
      invokeMcpTool: vi.fn(async (input) => {
        mcpCalls.push({ server: input.server, tool: input.tool });
        if (input.tool === 'check_turn') {
          return {
            success: true,
            text: JSON.stringify({ decision: 'block', reason: 'Run verification tests first' }),
          };
        }
        return { success: true, text: 'ok' };
      }),
    });

    const s1 = await runner.runStop({
      chatId: 'chat-stop',
      assistantText: 'Done',
      completionStatus: 'complete',
    });
    expect(s1.blocked).toBe(true);
    expect(s1.reason).toBe('Run verification tests first');

    const s2 = await runner.runStop({
      chatId: 'chat-stop',
      assistantText: 'Done 2',
      completionStatus: 'complete',
    });
    expect(s2.blocked).toBe(true);

    // 3rd consecutive Stop hook attempt hits maxConsecutiveBlocks=2 and allows turn completion
    const s3 = await runner.runStop({
      chatId: 'chat-stop',
      assistantText: 'Done 3',
      completionStatus: 'complete',
    });
    expect(s3.blocked).toBe(false);
    expect(s3.capReached).toBe(true);

    await runner.runNotification({
      chatId: 'chat-stop',
      kind: 'turn_failed',
      title: 'Alert',
      message: 'Turn failed',
    });
    expect(mcpCalls.some((c) => c.server === 'notify' && c.tool === 'send_alert')).toBe(true);
  });
});

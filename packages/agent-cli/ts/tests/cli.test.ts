import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';

import { acquireChatWriteLock } from '@steerable/agent-shell/storage/process-locks';
import type { AgentClient } from '@steerable/agent-client';
import type { SSEEvent } from '@steerable/agent-protocol';
import { createCli } from '../src/cli.js';
import { decisionFor, UNATTENDED_APPROVAL_REASON } from '../src/approve.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function capture(): { stream: Writable; text: () => string } {
  let body = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      body += String(chunk);
      callback();
    },
  });
  return { stream, text: () => body };
}

function client(overrides: Partial<AgentClient> = {}): AgentClient {
  return {
    lastStatus: 200,
    request: async () => ({ status: 200, data: { chatId: 'chat-1', chats: [] } }),
    stream: async function* () {
      yield { type: 'content', content: 'hello' } as SSEEvent;
      yield { type: 'done' } as SSEEvent;
    },
    events: async function* () {},
    decideApproval: async () => true,
    answerAsk: async () => true,
    close: async () => {},
    ...overrides,
  };
}

describe('createCli', () => {
  it('prints examples for --help', async () => {
    const stdout = capture();
    const code = await createCli({
      argv: ['--help'],
      stdout: stdout.stream,
      stderr: capture().stream,
      createClient: async () => client(),
    });
    expect(code).toBe(0);
    expect(stdout.text()).toContain('<product> run "列出当前目录"');
    expect(stdout.text()).toContain('<product> doctor');
  });

  it('replaces the product placeholder when the bin name is set', async () => {
    const stdout = capture();
    const stderr = capture();
    const code = await createCli({
      argv: ['--help'],
      commandName: 'agent',
      stdout: stdout.stream,
      stderr: stderr.stream,
      createClient: async () => client(),
    });
    expect(code).toBe(0);
    expect(stdout.text()).toContain('agent run "列出当前目录"');
    expect(stdout.text()).toContain('agent doctor');
    expect(stdout.text()).not.toContain('<product>');

    const ignored = capture();
    const ignoredCode = await createCli({
      argv: ['--help'],
      commandName: 'not a command',
      stdout: ignored.stream,
      stderr: capture().stream,
      createClient: async () => client(),
    });
    expect(ignoredCode).toBe(0);
    expect(ignored.text()).toContain('<product> doctor');
  });

  it('rejects an unknown command', async () => {
    const stderr = capture();
    const code = await createCli({
      argv: ['nope'],
      stdout: capture().stream,
      stderr: stderr.stream,
      createClient: async () => client(),
    });
    expect(code).toBe(2);
    expect(stderr.text()).toContain('unknown command');
  });

  it('writes stream-json lines for a finished turn', async () => {
    const stdout = capture();
    const code = await createCli({
      argv: ['run', 'say hello', '--stream-json', '--no-project', '--data-dir', tempDir()],
      stdout: stdout.stream,
      stderr: capture().stream,
      createClient: async () => client(),
    });
    expect(code).toBe(0);
    const lines = stdout.text().trim().split('\n').map((line) => JSON.parse(line) as SSEEvent);
    expect(lines.map((line) => line.type)).toEqual(['content', 'done']);
  });

  it('exits 3 when the default policy denies a tool', async () => {
    const kinds: string[] = [];
    let release: (kind: string) => void = () => {};
    const decided = new Promise<string>((resolve) => {
      release = resolve;
    });
    const stdout = capture();
    const code = await createCli({
      argv: ['run', 'delete it', '--no-project', '--data-dir', tempDir()],
      stdout: stdout.stream,
      stderr: capture().stream,
      createClient: async () => client({
        events: async function* () {
          yield {
            channel: 'approval:request',
            payload: { requestId: 'req-1', toolName: 'local_exec_shell', category: 'local' },
          };
        },
        decideApproval: async (_id, kind) => {
          kinds.push(kind);
          release(kind);
          return true;
        },
        stream: async function* () {
          await decided;
          yield { type: 'content', content: 'denied' } as SSEEvent;
          yield { type: 'done' } as SSEEvent;
        },
      }),
    });
    expect(kinds).toEqual(['deny_once']);
    expect(code).toBe(3);
  });

  it('exits 6 when the chat is busy', async () => {
    const stderr = capture();
    const code = await createCli({
      argv: ['run', '--chat', 'chat-1', 'again', '--no-project', '--data-dir', tempDir()],
      stdout: capture().stream,
      stderr: stderr.stream,
      createClient: async () => client({
        lastStatus: 409,
        stream: async function* () {
          yield { type: 'error', code: 'chat_busy', message: '该会话正在另一个进程中运行' } as SSEEvent;
        },
      }),
    });
    expect(code).toBe(6);
    expect(stderr.text()).toContain('另一个进程');
  });

  it('warns and allows every tool for allow-all', async () => {
    const stderr = capture();
    const kinds: Array<{ kind: string; reason?: string }> = [];
    const code = await createCli({
      argv: ['run', 'go', '--approve', 'allow-all', '--no-project', '--data-dir', tempDir()],
      stdout: capture().stream,
      stderr: stderr.stream,
      createClient: async () => client({
        events: async function* () {
          yield {
            channel: 'approval:request',
            payload: { requestId: 'req-2', toolName: 'local_exec_shell', category: 'local' },
          };
        },
        decideApproval: async (_id, kind, reason) => {
          kinds.push({ kind, reason });
          return true;
        },
      }),
    });
    expect(code).toBe(0);
    expect(kinds).toEqual([{ kind: 'allow_once', reason: UNATTENDED_APPROVAL_REASON }]);
    expect(stderr.text()).toContain('--approve allow-all');
  });

  it('lists chats from the client', async () => {
    const stdout = capture();
    const code = await createCli({
      argv: ['chat', 'list', '--data-dir', tempDir()],
      stdout: stdout.stream,
      stderr: capture().stream,
      createClient: async () => client({
        request: async () => ({ status: 200, data: { chats: [{ id: 'chat-9', title: 'Notes' }] } }),
      }),
    });
    expect(code).toBe(0);
    expect(stdout.text()).toContain('chat-9');
    expect(stdout.text()).toContain('Notes');
  });

  it('keeps host logs off the terminal while a command writes to stdout', async () => {
    const info = console.info;
    const error = console.error;
    const seen: Array<{ info: boolean; error: boolean }> = [];
    const code = await createCli({
      argv: ['probe', '--data-dir', tempDir()],
      stdout: process.stdout,
      stderr: capture().stream,
      env: {},
      createClient: async () => client(),
      commands: [{
        name: 'probe',
        summary: 'records console state',
        run: () => {
          seen.push({ info: console.info === info, error: console.error === error });
          return 0;
        },
      }],
    });
    expect(code).toBe(0);
    // The CLI reports its own failures in a form a user can act on, so the
    // host's error-level stack traces stay off the terminal too. The log file
    // still receives them.
    expect(seen).toEqual([{ info: false, error: false }]);
    expect(console.info).toBe(info);
    expect(console.error).toBe(error);
  });

  it('keeps host logs on the terminal with --verbose', async () => {
    const error = console.error;
    const seen: boolean[] = [];
    const code = await createCli({
      argv: ['probe', '--data-dir', tempDir(), '--verbose'],
      stdout: process.stdout,
      stderr: capture().stream,
      env: {},
      createClient: async () => client(),
      commands: [{
        name: 'probe',
        summary: 'records console state',
        run: () => {
          seen.push(console.error === error);
          return 0;
        },
      }],
    });
    expect(code).toBe(0);
    // `--verbose` is the request for the stack: do not swallow it.
    expect(seen).toEqual([true]);
    expect(console.error).toBe(error);
  });

  it('reports a busy chat and exits 78 when a check fails', async () => {
    const dir = tempDir();
    const lease = acquireChatWriteLock(dir, 'chat-busy');
    try {
      const stdout = capture();
      const code = await createCli({
        argv: ['doctor', '--data-dir', dir],
        stdout: stdout.stream,
        stderr: capture().stream,
        createClient: async () => client(),
      });
      // The fake client cannot boot a sidecar, so its check fails and the
      // report exits 78 while still listing the busy chat it found on disk.
      expect(code).toBe(78);
      expect(stdout.text()).toContain('Node.js');
      expect(stdout.text()).toContain(`日志：${path.join(dir, 'logs', 'main.log')}`);
      expect(stdout.text()).toContain('chat-busy');
    } finally {
      lease.release();
    }
  });

  it('prints doctor checks as JSON with stable ids and statuses', async () => {
    const dir = tempDir();
    const stdout = capture();
    const code = await createCli({
      argv: ['doctor', '--data-dir', dir, '--json'],
      stdout: stdout.stream,
      stderr: capture().stream,
      createClient: async () => client(),
    });
    expect(code).toBe(78);
    const rows = JSON.parse(stdout.text()) as Array<{ id: string; status: string }>;
    expect(rows.map((row) => row.id)).toContain('node');
    expect(rows.map((row) => row.id)).toContain('sidecar_python');
    expect(rows.map((row) => row.id)).toContain('lsp_servers');
    for (const row of rows) expect(['ok', 'warn', 'fail', 'skip']).toContain(row.status);
  });

  it('run --connection resolves by exact id or case-insensitive label and fails loud on disabled/missing/ambiguous', async () => {
    const connections = [
      { id: 'c1', label: 'Primary DeepSeek', provider: 'openai-compat', model: 'deepseek-chat', apiKey: 'sk-1', enabled: true },
      { id: 'c2', label: 'Local Ollama', provider: 'ollama', model: 'qwen3:8b', enabled: true },
      { id: 'c3', label: 'Disabled Conn', provider: 'openai-compat', model: 'gpt-5', apiKey: 'sk-3', enabled: false },
      { id: 'c4', label: 'Dup', provider: 'ollama', model: 'm1', enabled: true },
      { id: 'c5', label: 'dup', provider: 'ollama', model: 'm2', enabled: true },
    ];
    const sentBodies: Array<Record<string, unknown>> = [];
    const makeClient = () =>
      client({
        request: async (method, reqPath) => {
          if (method === 'GET' && reqPath === '/api/v2/local-settings/llm/connections') {
            return { status: 200, data: { defaultConnectionId: 'c1', connections } };
          }
          if (method === 'POST' && reqPath === '/api/v2/chats/new') {
            return { status: 200, data: { chatId: 'chat-conn' } };
          }
          return { status: 200, data: {} };
        },
        stream: async function* (_path, body) {
          sentBodies.push((body ?? {}) as Record<string, unknown>);
          yield { type: 'content', content: 'ok' } as SSEEvent;
          yield { type: 'done' } as SSEEvent;
        },
      });

    // Case-insensitive label match
    const okOut = capture();
    const okCode = await createCli({
      argv: ['run', 'hi', '--no-project', '--connection', 'local ollama'],
      stdout: okOut.stream,
      stderr: capture().stream,
      createClient: async () => makeClient(),
    });
    expect(okCode).toBe(0);
    expect(sentBodies[0]).toMatchObject({ llmConnectionId: 'c2', model: 'qwen3:8b' });

    // Disabled connection fails loud with exit code 2
    const disErr = capture();
    const disCode = await createCli({
      argv: ['run', 'hi', '--no-project', '--connection', 'c3'],
      stdout: capture().stream,
      stderr: disErr.stream,
      createClient: async () => makeClient(),
    });
    expect(disCode).toBe(2);
    expect(disErr.text()).toContain('disabled');

    // Ambiguous label fails loud with exit code 2
    const ambErr = capture();
    const ambCode = await createCli({
      argv: ['run', 'hi', '--no-project', '--connection', 'dup'],
      stdout: capture().stream,
      stderr: ambErr.stream,
      createClient: async () => makeClient(),
    });
    expect(ambCode).toBe(2);
    expect(ambErr.text()).toContain('ambiguous');

    // Missing connection fails loud with exit code 2
    const missErr = capture();
    const missCode = await createCli({
      argv: ['run', 'hi', '--no-project', '--connection', 'nope'],
      stdout: capture().stream,
      stderr: missErr.stream,
      createClient: async () => makeClient(),
    });
    expect(missCode).toBe(2);
    expect(missErr.text()).toContain('unknown --connection');
  });
});

describe('decisionFor', () => {
  it('follows the declared mode', () => {
    const read = { policy: 'allow-read' as const, answerAsk: false };
    const deny = { policy: 'deny' as const, answerAsk: false };
    const all = { policy: 'allow-all' as const, answerAsk: true };
    expect(decisionFor(read, { mode: 'read' }, 'run')).toBe('allow_once');
    expect(decisionFor(read, { mode: 'destructive' }, 'run')).toBe('deny_once');
    expect(decisionFor(read, { mode: 'destructive' }, 'tui')).toBe('prompt');
    expect(decisionFor(deny, { mode: 'read' }, 'run')).toBe('deny_once');
    expect(decisionFor(all, { mode: 'other' }, 'run')).toBe('allow_once');
    expect(decisionFor({ policy: 'ask', answerAsk: false }, { mode: 'read' }, 'tui')).toBe('prompt');
  });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-'));
  dirs.push(dir);
  return dir;
}

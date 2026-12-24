import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('../../src/log.js', () => ({
  log: { warn: mocks.warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { setActiveEgressProxyEndpoint } from '../../src/sidecar/egress-state.js';
import { createProcessSpawnHandler } from '../../src/sidecar/reverse-spawn.js';

describe('host.process.spawn helper stderr', () => {
  const platform = process.platform;
  const previous = process.env.DEEPPATH_WIN_SPAWN_HELPER;
  const previousDataDir = process.env.DEEPPATH_USER_DATA_DIR;
  let scratch = '';

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'win-spawn-helper-stderr-'));
    const helper = join(scratch, 'win-spawn-helper.exe');
    writeFileSync(helper, '');
    process.env.DEEPPATH_WIN_SPAWN_HELPER = helper;
    process.env.DEEPPATH_USER_DATA_DIR = join(scratch, 'user-data');
    setActiveEgressProxyEndpoint(null);
    Object.defineProperty(process, 'platform', { value: 'win32' });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    if (previous === undefined) delete process.env.DEEPPATH_WIN_SPAWN_HELPER;
    else process.env.DEEPPATH_WIN_SPAWN_HELPER = previous;
    if (previousDataDir === undefined) delete process.env.DEEPPATH_USER_DATA_DIR;
    else process.env.DEEPPATH_USER_DATA_DIR = previousDataDir;
    setActiveEgressProxyEndpoint(null);
    rmSync(scratch, { recursive: true, force: true });
    mocks.spawn.mockReset();
    mocks.warn.mockReset();
  });

  it('writes helper diagnostics to the host log and keeps them out of the result', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    mocks.spawn.mockReturnValue(child);
    const running = createProcessSpawnHandler()({ command: 'echo hi', policy: { writableRoots: [] } });
    child.stderr.write('job object assigned\n\n');
    child.stdout.write(`${JSON.stringify({ type: 'stdout', data: 'hi\n' })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    child.stdout.write(`${JSON.stringify({ type: 'exit', code: 0, sandbox: { backend: 'windows-restricted-token' } })}\n`);

    expect(await running).toEqual({
      exitCode: 0,
      stdout: 'hi\n',
      stderr: '',
      truncated: false,
      sandbox: { backend: 'windows-restricted-token', enforcement: 'full' },
    });
    expect(mocks.spawn.mock.calls[0]?.[2]).toMatchObject({ stdio: ['pipe', 'pipe', 'pipe'] });
    expect(mocks.warn.mock.calls).toEqual([['[host-spawn] helper', 'job object assigned']]);
  });

  it('forwards host private deny_read_roots and active egress proxy_url to win-spawn-helper', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    let writtenSpec = '';
    child.stdin.on('data', (chunk) => {
      writtenSpec += String(chunk);
    });
    mocks.spawn.mockReturnValue(child);
    setActiveEgressProxyEndpoint('127.0.0.1:49888');

    const running = createProcessSpawnHandler()({
      command: 'curl https://example.com',
      cwd: scratch,
      policy: {
        writableRoots: [scratch],
        network: true,
        allowedHosts: ['127.0.0.1:49888'],
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    child.stdout.write(
      `${JSON.stringify({
        type: 'exit',
        code: 0,
        sandbox: {
          backend: 'windows-restricted-token',
          notEnforced: ['allowedHosts'],
        },
      })}\n`,
    );

    const res = await running;
    expect(res).toMatchObject({
      exitCode: 0,
      sandbox: { backend: 'windows-restricted-token', enforcement: 'partial' },
    });

    const parsed = JSON.parse(writtenSpec.trim()) as {
      deny_read_roots: string[];
      proxy_url?: string;
      writable_roots: string[];
    };
    const userDataDir = join(scratch, 'user-data');
    expect(parsed.proxy_url).toBe('http://127.0.0.1:49888');
    expect(parsed.deny_read_roots).toEqual(
      expect.arrayContaining([
        join(userDataDir, 'memory'),
        join(userDataDir, 'authoring-candidates'),
        join(userDataDir, 'credential-master-key.bin'),
        join(userDataDir, 'mcp-oauth-vault.json'),
      ]),
    );
  });
});

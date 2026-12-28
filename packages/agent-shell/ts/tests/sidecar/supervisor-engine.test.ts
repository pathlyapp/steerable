import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  resolveRustSidecarBinary,
  resolveSidecarEngine,
  SidecarBootError,
  SidecarSupervisor,
} from '../../src/sidecar/index.js';

describe('SidecarSupervisor engine toggle', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults to rust and respects STEERABLE_SIDECAR_ENGINE and explicit option', () => {
    expect(resolveSidecarEngine(undefined, {})).toBe('rust');
    expect(resolveSidecarEngine(undefined, { STEERABLE_SIDECAR_ENGINE: 'python' })).toBe('python');
    expect(resolveSidecarEngine(undefined, { STEERABLE_SIDECAR_ENGINE: ' PYTHON ' })).toBe('python');
    expect(resolveSidecarEngine(undefined, { STEERABLE_SIDECAR_ENGINE: 'rust' })).toBe('rust');
    expect(resolveSidecarEngine(undefined, { STEERABLE_SIDECAR_ENGINE: ' RUST ' })).toBe('rust');
    expect(resolveSidecarEngine('python', { STEERABLE_SIDECAR_ENGINE: 'rust' })).toBe('python');
    expect(resolveSidecarEngine('rust', { STEERABLE_SIDECAR_ENGINE: 'python' })).toBe('rust');
    expect(() =>
      resolveSidecarEngine(undefined, { STEERABLE_SIDECAR_ENGINE: 'wasm' }),
    ).toThrow(SidecarBootError);
  });

  it('resolves explicit Rust sidecar binary and fails loud when missing', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sidecar-engine-test-'));
    tempDirs.push(dir);
    const binPath = path.join(dir, 'steerable-sidecar');
    writeFileSync(binPath, '#!/bin/sh\nexit 0\n');
    chmodSync(binPath, 0o755);

    expect(resolveRustSidecarBinary(binPath, {})).toBe(binPath);
    expect(resolveRustSidecarBinary(undefined, { STEERABLE_SIDECAR_BINARY: binPath })).toBe(binPath);
    expect(() =>
      resolveRustSidecarBinary(path.join(dir, 'missing-bin'), {}),
    ).toThrow(SidecarBootError);
    expect(() =>
      resolveRustSidecarBinary(undefined, {
        STEERABLE_SIDECAR_BINARY: path.join(dir, 'missing-env-bin'),
      }),
    ).toThrow(SidecarBootError);
  });

  it('boots a Rust-mode sidecar binary directly without python -m flags and answers system.ping', async () => {
    if (process.platform === 'win32') return;
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sidecar-rust-boot-'));
    tempDirs.push(dir);
    const scriptPath = path.join(dir, 'mock-rust-sidecar');
    writeFileSync(
      scriptPath,
      `#!${process.execPath}
const readline = require('node:readline');
if (process.argv.includes('-m')) {
  process.stderr.write('unexpected python -m flag in rust mode\\n');
  process.exit(2);
}
const ready = JSON.stringify({
  status: 'ok',
  version: '0.1.0',
  protocolVersion: '0.1.0',
  pid: process.pid,
  engine: 'rust',
  argv: process.argv.slice(2),
});
process.stderr.write('__SIDECAR_READY__:' + ready + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'system.ping') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        status: 'ok',
        version: '0.1.0',
        protocolVersion: '0.1.0',
        uptimeMs: 1,
        pid: process.pid,
        pythonVersion: 'rust',
        platform: process.platform + '-' + process.arch,
        loadedProviders: ['openai_compat'],
        loadedTools: 0,
        activeTraces: 0,
      },
    }) + '\\n');
  } else if (req.method === 'system.shutdown' || req.method === 'system.shutdown_now') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: null }) + '\\n');
    process.exit(0);
  }
});
`,
    );
    chmodSync(scriptPath, 0o755);

    const supervisor = await SidecarSupervisor.start({
      engine: 'rust',
      sidecarBinary: scriptPath,
      args: ['--storage-path', path.join(dir, 'sessions.db')],
      sandbox: false,
      healthIntervalMs: 0,
    });
    try {
      expect(supervisor.getEngine()).toBe('rust');
      const health = await supervisor.ping();
      expect(health.pythonVersion).toBe('rust');
    } finally {
      await supervisor.shutdown();
    }
  });
});

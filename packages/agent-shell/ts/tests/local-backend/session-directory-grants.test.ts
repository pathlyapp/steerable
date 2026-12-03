/**
 * Session directory grants reject the filesystem root, the home directory,
 * and credential folders, and remember a normal folder for one chat.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearChatGrantedDirectoriesForTests,
  extractSuggestedDirectoryGrant,
  grantChatDirectories,
  listChatGrantedDirectories,
  normalizeGrantableDirectory,
} from '../../src/local-backend/session-directory-grants.js';
import { setSidecarSupervisor } from '../../src/sidecar/handle.js';
import type { SidecarSupervisor } from '../../src/sidecar/supervisor.js';

const home = '/Users/phase20-home';

afterEach(() => {
  clearChatGrantedDirectoriesForTests();
  setSidecarSupervisor(null);
});

describe('normalizeGrantableDirectory', () => {
  it('rejects the filesystem root, home, and credential directories', () => {
    expect(normalizeGrantableDirectory('/', home)).toBeNull();
    expect(normalizeGrantableDirectory(home, home)).toBeNull();
    expect(normalizeGrantableDirectory('~', home)).toBeNull();
    expect(normalizeGrantableDirectory(path.join(home, '.ssh'), home)).toBeNull();
    expect(normalizeGrantableDirectory(path.join(home, '.aws', 'credentials'), home)).toBeNull();
    expect(normalizeGrantableDirectory('relative/notes', home)).toBeNull();
  });

  it('accepts a normal absolute directory', () => {
    const dir = path.join(os.tmpdir(), 'phase20-grant-ok');
    const accepted = normalizeGrantableDirectory(dir, home);
    expect(accepted).toBeTruthy();
    expect(accepted).not.toBe(home);
  });
});

describe('grantChatDirectories', () => {
  it('remembers a directory for one chat without calling the sidecar', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase20-grant-'));
    const granted = await grantChatDirectories('chat-a', [dir, path.join(home, '.ssh')], {
      syncSidecar: false,
      homeDir: home,
    });
    expect(granted).toEqual(listChatGrantedDirectories('chat-a'));
    expect(listChatGrantedDirectories('chat-a').some((item) => item.endsWith(path.basename(dir)))).toBe(true);
    expect(listChatGrantedDirectories('chat-b')).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('pushes the granted roots to the running sidecar turn', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase20-live-'));
    const calls: Array<{ method: string; params: unknown }> = [];
    setSidecarSupervisor({
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        return { ok: true };
      },
    } as unknown as SidecarSupervisor);
    await grantChatDirectories('chat-live', [dir], { homeDir: home });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('chat.grant_roots');
    expect(calls[0]?.params).toMatchObject({ chatId: 'chat-live' });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('extractSuggestedDirectoryGrant', () => {
  it('offers the parent of a file outside the writable roots', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'phase20-outside-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'phase20-workspace-'));
    const file = path.join(outside, 'notes.txt');
    fs.writeFileSync(file, 'ok');
    expect(extractSuggestedDirectoryGrant({
      toolName: 'local_write_file',
      arguments: { path: file },
      workspaceRoot: workspace,
      writableRoots: [workspace],
      homeDir: home,
    })).toBeTruthy();
    expect(extractSuggestedDirectoryGrant({
      toolName: 'local_write_file',
      arguments: { path: path.join(workspace, 'inside.txt') },
      workspaceRoot: workspace,
      writableRoots: [workspace],
      homeDir: home,
    })).toBeUndefined();
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });
});

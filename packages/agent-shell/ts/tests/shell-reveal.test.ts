import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { shellRevealPath } from '../src/runtime.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('shellRevealPath', () => {
  it('returns an explicit error when neither target nor parent directory exists', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'steerable-reveal-'));
    tempDirs.push(base);
    const missingNested = path.join(base, 'missing-parent', 'missing-file.txt');
    const err = await shellRevealPath(missingNested);
    expect(err).toBe('Target path does not exist');
  });
});

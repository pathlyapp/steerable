/**
 * Shared scratch directory for local_run_snippet scripts.
 *
 * Lives outside local-executor so the turn router can add it to the exec
 * sandbox without importing the executor module (tests mock that module).
 */
import os from 'node:os';
import path from 'node:path';
import { mkdirSync } from 'node:fs';

import { canonicalFencePath } from './fence-path.js';

/** Create `<tmpdir>/agent-shell-code` and return its canonical path. */
export function ensureCodeScratchDir(): string {
  const dir = path.join(os.tmpdir(), 'agent-shell-code');
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // Scratch directory creation is retried asynchronously in runCode.
  }
  return canonicalFencePath(dir);
}

/**
 * Host-side LSP lifecycle manager (`(projectRoot, languageGroup) -> LspClient`).
 *
 * Enforces `fence-path.ts` workspace boundaries, pools active language server
 * processes per project root, evicts idle servers after 5 minutes, and provides
 * silent degradation + bounded post-write incremental diagnostic summaries.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalFencePath,
  canonicalPathInside,
  expandFencePath,
  resolveFencePath,
} from '../fence-path.js';
import { buildProjectRootViolation } from '../local-executor.js';
import {
  LspClient,
  type FormattedLspDiagnostic,
  type FormattedLspLocation,
  type FormattedLspSymbol,
} from './client.js';
import {
  detectLanguageServers,
  installHintForGroup,
  languageForFilePath,
  resolveLanguageServer,
  type DetectedLspServer,
  type FileLanguageMatch,
  type LspLanguageGroup,
  type LspServerOverrides,
} from './servers.js';

export const DEFAULT_LSP_IDLE_TTL_MS = 5 * 60_000;
export const DEFAULT_POST_WRITE_MAX_DIAGNOSTICS = 10;
export const DEFAULT_POST_WRITE_SETTLE_MS = 450;

export interface LspManagerOptions {
  readonly idleTtlMs?: number;
  readonly requestTimeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly overrides?: LspServerOverrides;
  readonly now?: () => number;
  readonly sweepIntervalMs?: number;
}

export interface LspReadScope {
  readonly projectRoot?: string | null;
  readonly additionalReadRoots?: readonly string[] | null;
}

export interface PostWriteDiagnosticSummary {
  readonly server: string;
  readonly languageId: string;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly diagnostics: readonly FormattedLspDiagnostic[];
  readonly truncated: boolean;
}

interface PooledEntry {
  readonly key: string;
  readonly root: string;
  readonly group: LspLanguageGroup;
  client: LspClient | null;
  pending: Promise<LspClient> | null;
  lastUsedAt: number;
}

export class LspManager {
  private readonly idleTtlMs: number;
  private readonly requestTimeoutMs?: number;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly overrides?: LspServerOverrides;
  private readonly now: () => number;
  private readonly pool = new Map<string, PooledEntry>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private availabilityCache: { checkedAt: number; value: boolean } | null = null;
  private disposed = false;

  constructor(options: LspManagerOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_LSP_IDLE_TTL_MS;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.env = options.env;
    this.overrides = options.overrides;
    this.now = options.now ?? (() => Date.now());

    const sweepMs = options.sweepIntervalMs ?? Math.min(60_000, Math.max(5_000, Math.floor(this.idleTtlMs / 2)));
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.evictIdle();
      }, sweepMs);
      if (typeof this.sweepTimer.unref === 'function') {
        this.sweepTimer.unref();
      }
    }
  }

  /**
   * Returns `true` when at least one built-in language server binary or override
   * is available on this host. Cached briefly to keep `ToolRouter.listSchemas()` fast.
   */
  hasAnyServerAvailable(projectRoot?: string | null): boolean {
    if (this.disposed) return false;
    const now = this.now();
    if (!projectRoot && this.availabilityCache && now - this.availabilityCache.checkedAt < 30_000) {
      return this.availabilityCache.value;
    }
    const detected = this.detectServers(projectRoot);
    const available = detected.some((s) => s.available);
    if (!projectRoot) {
      this.availabilityCache = { checkedAt: now, value: available };
    }
    return available;
  }

  detectServers(projectRoot?: string | null): DetectedLspServer[] {
    return detectLanguageServers({
      projectRoot,
      env: this.env,
      overrides: this.overrides,
    });
  }

  activeClientCount(): number {
    let count = 0;
    for (const entry of this.pool.values()) {
      if (entry.client && entry.client.isAlive()) count += 1;
    }
    return count;
  }

  /**
   * Validates that `rawPath` is non-empty, resolves inside `projectRoot` (or
   * `additionalReadRoots`), and maps to a supported LSP language.
   */
  resolveTargetFile(
    rawPath: string,
    scope: LspReadScope,
  ):
    | { ok: true; filePath: string; workspaceRoot: string; language: FileLanguageMatch }
    | { ok: false; code: string; error: string } {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      return { ok: false, code: 'INVALID_PATH', error: 'path is required' };
    }

    const projectRoot = scope.projectRoot?.trim() ? expandFencePath(scope.projectRoot) : null;
    const resolved = resolveFencePath(trimmed, projectRoot);

    if (projectRoot) {
      const allowedExtras = (scope.additionalReadRoots ?? []).map((r) => expandFencePath(r));
      const insideRoot = canonicalPathInside(projectRoot, resolved);
      const insideExtra = allowedExtras.some((extra) => canonicalPathInside(extra, resolved));
      if (!insideRoot && !insideExtra) {
        return {
          ok: false,
          code: 'PATH_OUTSIDE_WORKSPACE',
          error: buildProjectRootViolation(resolved, projectRoot),
        };
      }
    }

    const language = languageForFilePath(resolved);
    if (!language) {
      return {
        ok: false,
        code: 'UNSUPPORTED_LANGUAGE',
        error: `Unsupported file extension for LSP: ${path.extname(resolved) || '(none)'}. Supported: TypeScript/JavaScript (.ts/.tsx/.js/.jsx), Python (.py/.pyi), Rust (.rs).`,
      };
    }

    const workspaceRoot = projectRoot ?? canonicalFencePath(path.dirname(resolved));
    return {
      ok: true,
      filePath: resolved,
      workspaceRoot,
      language,
    };
  }

  private poolKey(workspaceRoot: string, group: LspLanguageGroup): string {
    return `${canonicalFencePath(workspaceRoot)}\0${group}`;
  }

  async getOrStartClient(
    workspaceRoot: string,
    group: LspLanguageGroup,
  ): Promise<
    | { ok: true; client: LspClient }
    | { ok: false; code: 'LSP_SERVER_UNAVAILABLE' | 'LSP_START_FAILED'; error: string; installHint?: string }
  > {
    if (this.disposed) {
      return { ok: false, code: 'LSP_START_FAILED', error: 'LspManager is disposed' };
    }
    const canonicalRoot = canonicalFencePath(workspaceRoot);
    const key = this.poolKey(canonicalRoot, group);
    const existing = this.pool.get(key);
    const now = this.now();

    if (existing?.client && existing.client.isAlive()) {
      existing.lastUsedAt = now;
      return { ok: true, client: existing.client };
    }
    if (existing?.pending) {
      try {
        const client = await existing.pending;
        existing.lastUsedAt = this.now();
        return { ok: true, client };
      } catch (err) {
        return {
          ok: false,
          code: 'LSP_START_FAILED',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const serverCmd = resolveLanguageServer(group, {
      projectRoot: canonicalRoot,
      env: this.env,
      overrides: this.overrides,
    });
    if (!serverCmd) {
      const hint = installHintForGroup(group);
      return {
        ok: false,
        code: 'LSP_SERVER_UNAVAILABLE',
        error: `No language server binary found for ${group}. Install one with: ${hint}`,
        installHint: hint,
      };
    }

    const entry: PooledEntry = {
      key,
      root: canonicalRoot,
      group,
      client: null,
      pending: null,
      lastUsedAt: now,
    };
    this.pool.set(key, entry);

    const startTask = (async () => {
      const client = new LspClient({
        projectRoot: canonicalRoot,
        server: serverCmd,
        requestTimeoutMs: this.requestTimeoutMs,
        env: this.env,
        now: this.now,
        onExit: () => {
          const current = this.pool.get(key);
          if (current?.client === client) {
            this.pool.delete(key);
          }
        },
      });
      await client.ensureStarted();
      entry.client = client;
      entry.pending = null;
      entry.lastUsedAt = this.now();
      return client;
    })();

    entry.pending = startTask;
    try {
      const client = await startTask;
      return { ok: true, client };
    } catch (err) {
      this.pool.delete(key);
      return {
        ok: false,
        code: 'LSP_START_FAILED',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Attaches a single-line source preview strictly for target locations inside
   * allowed workspace roots so definition/reference jumps never leak external file contents.
   */
  async enrichLocationsWithPreview(
    locations: readonly FormattedLspLocation[],
    scope: LspReadScope,
    maxLocations = 50,
  ): Promise<FormattedLspLocation[]> {
    const projectRoot = scope.projectRoot?.trim() ? expandFencePath(scope.projectRoot) : null;
    const extras = (scope.additionalReadRoots ?? []).map((r) => expandFencePath(r));
    const bounded = locations.slice(0, maxLocations);
    const fileLinesCache = new Map<string, string[] | null>();

    const canReadPreview = (candidate: string): boolean => {
      if (!projectRoot) return true;
      if (canonicalPathInside(projectRoot, candidate)) return true;
      return extras.some((extra) => canonicalPathInside(extra, candidate));
    };

    const out: FormattedLspLocation[] = [];
    for (const loc of bounded) {
      if (!canReadPreview(loc.path)) {
        out.push(loc);
        continue;
      }
      if (!fileLinesCache.has(loc.path)) {
        try {
          const text = await fs.readFile(loc.path, 'utf8');
          fileLinesCache.set(loc.path, text.split(/\r?\n/));
        } catch {
          fileLinesCache.set(loc.path, null);
        }
      }
      const lines = fileLinesCache.get(loc.path);
      const lineText = lines?.[loc.line - 1]?.trim();
      out.push(
        lineText
          ? { ...loc, preview: lineText.length > 200 ? `${lineText.slice(0, 200)}…` : lineText }
          : loc,
      );
    }
    return out;
  }

  /**
   * Optional bounded post-write incremental diagnostic summary for `local_write_file`
   * and `local_edit_file`. Silently returns `null` when unsupported, disabled,
   * missing a language server binary, or on any subprocess error.
   */
  async collectPostWriteDiagnostics(input: {
    filePath: string;
    projectRoot?: string | null;
    additionalReadRoots?: readonly string[] | null;
    maxItems?: number;
    settleMs?: number;
  }): Promise<PostWriteDiagnosticSummary | null> {
    const env = this.env ?? process.env;
    if (this.disposed || env.STEERABLE_LSP_POST_WRITE === '0') {
      return null;
    }
    const target = this.resolveTargetFile(input.filePath, {
      projectRoot: input.projectRoot,
      additionalReadRoots: input.additionalReadRoots,
    });
    if (!target.ok) return null;

    // Silent fast-exit when no server binary is installed for this language.
    const serverCmd = resolveLanguageServer(target.language.group, {
      projectRoot: target.workspaceRoot,
      env: this.env,
      overrides: this.overrides,
    });
    if (!serverCmd) return null;

    try {
      const acquired = await this.getOrStartClient(target.workspaceRoot, target.language.group);
      if (!acquired.ok) return null;
      const all = await acquired.client.getDiagnostics(
        target.filePath,
        target.language.languageId,
        { settleMs: input.settleMs ?? DEFAULT_POST_WRITE_SETTLE_MS },
      );
      const errorsAndWarnings = all.filter(
        (d) => d.severity === 'error' || d.severity === 'warning',
      );
      const errorCount = errorsAndWarnings.filter((d) => d.severity === 'error').length;
      const warningCount = errorsAndWarnings.filter((d) => d.severity === 'warning').length;
      const cap = Math.max(1, input.maxItems ?? DEFAULT_POST_WRITE_MAX_DIAGNOSTICS);
      return {
        server: acquired.client.server.serverName,
        languageId: target.language.languageId,
        errorCount,
        warningCount,
        diagnostics: errorsAndWarnings.slice(0, cap),
        truncated: errorsAndWarnings.length > cap,
      };
    } catch {
      return null;
    }
  }

  /**
   * Evicts and disposes language server clients that have been idle longer than `idleTtlMs`.
   */
  async evictIdle(now: number = this.now()): Promise<number> {
    const toDispose: LspClient[] = [];
    for (const [key, entry] of this.pool.entries()) {
      if (entry.pending) continue;
      const lastActive = Math.max(entry.lastUsedAt, entry.client?.lastActivityAt ?? 0);
      if (now - lastActive >= this.idleTtlMs) {
        this.pool.delete(key);
        if (entry.client) toDispose.push(entry.client);
      }
    }
    await Promise.allSettled(toDispose.map((c) => c.dispose()));
    return toDispose.length;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const clients: LspClient[] = [];
    for (const entry of this.pool.values()) {
      if (entry.client) clients.push(entry.client);
    }
    this.pool.clear();
    await Promise.allSettled(clients.map((c) => c.dispose()));
  }
}

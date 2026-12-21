/**
 * Stdio JSON-RPC 2.0 Language Server Protocol client.
 *
 * Manages one language server child process for a `(projectRoot, group)` pair,
 * handles document open/change/save synchronization, responds to server-initiated
 * requests (`workspace/configuration`, `client/registerCapability`), caches
 * pushed `textDocument/publishDiagnostics` notifications, and executes read-only
 * navigation requests with 1-based model coordinates.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeLspMessage, LspMessageDecoder } from './framing.js';
import type { LspLanguageId, LspServerCommand } from './servers.js';

export const DEFAULT_LSP_REQUEST_TIMEOUT_MS = 15_000;
export const MAX_HOVER_CHARS = 8_000;

export type LspDiagnosticSeverity = 'error' | 'warning' | 'information' | 'hint';

export interface FormattedLspDiagnostic {
  readonly line: number;
  readonly character: number;
  readonly endLine: number;
  readonly endCharacter: number;
  readonly severity: LspDiagnosticSeverity;
  readonly message: string;
  readonly code?: string | number;
  readonly source?: string;
}

export interface FormattedLspLocation {
  readonly path: string;
  readonly relativePath?: string;
  readonly line: number;
  readonly character: number;
  readonly endLine: number;
  readonly endCharacter: number;
  readonly preview?: string;
}

export interface FormattedLspSymbol {
  readonly name: string;
  readonly kind: string;
  readonly detail?: string;
  readonly containerName?: string;
  readonly line: number;
  readonly character: number;
  readonly endLine: number;
  readonly endCharacter: number;
}

interface RawLspPosition {
  line: number;
  character: number;
}

interface RawLspRange {
  start: RawLspPosition;
  end: RawLspPosition;
}

interface RawLspDiagnostic {
  range?: RawLspRange;
  severity?: number;
  code?: string | number;
  source?: string;
  message?: string;
}

interface RawLspLocation {
  uri?: string;
  range?: RawLspRange;
  targetUri?: string;
  targetSelectionRange?: RawLspRange;
  targetRange?: RawLspRange;
}

interface RawDocumentSymbol {
  name?: string;
  detail?: string;
  kind?: number;
  range?: RawLspRange;
  selectionRange?: RawLspRange;
  children?: RawDocumentSymbol[];
  location?: { uri?: string; range?: RawLspRange };
  containerName?: string;
}

interface PendingRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface OpenDocumentState {
  version: number;
  languageId: LspLanguageId;
  content: string;
}

interface DiagnosticWaiter {
  readonly minSeq: number;
  readonly resolve: (items: FormattedLspDiagnostic[]) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const SYMBOL_KIND_NAMES: Readonly<Record<number, string>> = {
  1: 'file',
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'field',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  15: 'string',
  16: 'number',
  17: 'boolean',
  18: 'array',
  19: 'object',
  20: 'key',
  21: 'null',
  22: 'enum_member',
  23: 'struct',
  24: 'event',
  25: 'operator',
  26: 'type_parameter',
};

export function filePathToUri(filePath: string): string {
  return pathToFileURL(path.resolve(filePath)).href;
}

export function uriToFilePath(uri: string): string | null {
  if (!uri.startsWith('file:')) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

function mapDiagnosticSeverity(severity?: number): LspDiagnosticSeverity {
  if (severity === 1) return 'error';
  if (severity === 2) return 'warning';
  if (severity === 3) return 'information';
  if (severity === 4) return 'hint';
  return 'error';
}

function normalizeRange(range?: RawLspRange): {
  line: number;
  character: number;
  endLine: number;
  endCharacter: number;
} {
  const startLine = Math.max(0, Math.floor(range?.start?.line ?? 0)) + 1;
  const startChar = Math.max(0, Math.floor(range?.start?.character ?? 0)) + 1;
  const endLine = Math.max(startLine, Math.floor(range?.end?.line ?? 0) + 1);
  const endChar = Math.max(0, Math.floor(range?.end?.character ?? 0)) + 1;
  return {
    line: startLine,
    character: startChar,
    endLine,
    endCharacter: endChar,
  };
}

function formatRawDiagnostics(rawList: unknown): FormattedLspDiagnostic[] {
  if (!Array.isArray(rawList)) return [];
  const out: FormattedLspDiagnostic[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as RawLspDiagnostic;
    const message = typeof raw.message === 'string' ? raw.message.trim() : '';
    if (!message) continue;
    const pos = normalizeRange(raw.range);
    out.push({
      ...pos,
      severity: mapDiagnosticSeverity(raw.severity),
      message,
      ...(typeof raw.code === 'string' || typeof raw.code === 'number' ? { code: raw.code } : {}),
      ...(typeof raw.source === 'string' && raw.source.trim() ? { source: raw.source.trim() } : {}),
    });
  }
  return out;
}

function normalizeHoverContents(contents: unknown): string {
  if (!contents) return '';
  if (typeof contents === 'string') return contents.trim();
  if (Array.isArray(contents)) {
    return contents
      .map((part) => normalizeHoverContents(part))
      .filter(Boolean)
      .join('\n\n');
  }
  if (typeof contents === 'object') {
    const rec = contents as Record<string, unknown>;
    if (typeof rec.value === 'string') {
      const lang = typeof rec.language === 'string' ? rec.language.trim() : '';
      const val = rec.value.trim();
      if (!val) return '';
      return lang ? `\`\`\`${lang}\n${val}\n\`\`\`` : val;
    }
  }
  return '';
}

function flattenSymbols(
  items: unknown,
  out: FormattedLspSymbol[],
  maxItems: number,
  parentName?: string,
): void {
  if (!Array.isArray(items) || out.length >= maxItems) return;
  for (const rawItem of items) {
    if (out.length >= maxItems) break;
    if (!rawItem || typeof rawItem !== 'object') continue;
    const sym = rawItem as RawDocumentSymbol;
    const name = typeof sym.name === 'string' ? sym.name.trim() : '';
    if (!name) continue;
    const range = sym.selectionRange ?? sym.range ?? sym.location?.range;
    const pos = normalizeRange(range);
    const kindName = SYMBOL_KIND_NAMES[sym.kind ?? 0] ?? 'symbol';
    const container =
      typeof sym.containerName === 'string' && sym.containerName.trim()
        ? sym.containerName.trim()
        : parentName;
    out.push({
      name,
      kind: kindName,
      ...pos,
      ...(typeof sym.detail === 'string' && sym.detail.trim()
        ? { detail: sym.detail.trim() }
        : {}),
      ...(container ? { containerName: container } : {}),
    });
    if (Array.isArray(sym.children) && sym.children.length > 0) {
      flattenSymbols(sym.children, out, maxItems, name);
    }
  }
}

export interface LspClientOptions {
  readonly projectRoot: string;
  readonly server: LspServerCommand;
  readonly requestTimeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly onExit?: () => void;
}

export class LspClient {
  readonly projectRoot: string;
  readonly server: LspServerCommand;

  private readonly requestTimeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly onExitCallback?: () => void;
  private readonly decoder = new LspMessageDecoder();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly openDocs = new Map<string, OpenDocumentState>();
  private readonly diagnosticsCache = new Map<
    string,
    { seq: number; items: FormattedLspDiagnostic[] }
  >();
  private readonly diagnosticWaiters = new Map<string, Set<DiagnosticWaiter>>();

  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private diagSeq = 0;
  private serverCapabilities: Record<string, unknown> = {};
  private startPromise: Promise<void> | null = null;
  private closed = false;
  private stderrTail = '';
  lastActivityAt: number;

  constructor(options: LspClientOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.server = options.server;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_LSP_REQUEST_TIMEOUT_MS;
    this.env = options.env ?? process.env;
    this.now = options.now ?? (() => Date.now());
    this.lastActivityAt = this.now();
    this.onExitCallback = options.onExit;
  }

  isAlive(): boolean {
    return !this.closed && this.child !== null && this.child.exitCode === null;
  }

  async ensureStarted(): Promise<void> {
    if (this.closed) {
      throw new Error(`LSP client (${this.server.serverName}) has already closed`);
    }
    if (!this.startPromise) {
      this.startPromise = this.boot();
    }
    return this.startPromise;
  }

  private async boot(): Promise<void> {
    const useShell =
      process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.server.command);
    const child = spawn(this.server.command, [...this.server.args], {
      cwd: this.projectRoot,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: useShell,
    });
    this.child = child;

    child.stdout.on('data', (chunk: Buffer) => {
      try {
        const messages = this.decoder.push(chunk);
        for (const msg of messages) {
          this.handleIncomingMessage(msg);
        }
      } catch (err) {
        this.failAllPending(
          err instanceof Error ? err : new Error(`LSP framing failure: ${String(err)}`),
        );
        void this.dispose();
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-2048);
    });

    child.on('error', (err) => {
      this.closed = true;
      this.failAllPending(
        new Error(`Failed to launch ${this.server.serverName}: ${err.message}`),
      );
      this.onExitCallback?.();
    });

    child.on('close', (code, signal) => {
      const wasClosed = this.closed;
      this.closed = true;
      const reason = this.stderrTail.trim()
        ? ` (${this.stderrTail.trim().slice(-300)})`
        : '';
      this.failAllPending(
        new Error(
          `LSP server ${this.server.serverName} exited (code=${String(code)}, signal=${String(signal)})${reason}`,
        ),
      );
      if (!wasClosed) {
        this.onExitCallback?.();
      }
    });

    const rootUri = filePathToUri(this.projectRoot);
    const initResult = (await this.sendRequest('initialize', {
      processId: process.pid,
      rootPath: this.projectRoot,
      rootUri,
      workspaceFolders: [
        {
          uri: rootUri,
          name: path.basename(this.projectRoot) || 'workspace',
        },
      ],
      capabilities: {
        workspace: {
          configuration: true,
          workspaceFolders: true,
        },
        textDocument: {
          synchronization: {
            dynamicRegistration: false,
            willSave: false,
            willSaveWaitUntil: false,
            didSave: true,
          },
          publishDiagnostics: {
            relatedInformation: true,
          },
          diagnostic: {
            dynamicRegistration: false,
          },
          definition: {
            linkSupport: true,
          },
          references: {},
          hover: {
            contentFormat: ['markdown', 'plaintext'],
          },
          documentSymbol: {
            hierarchicalDocumentSymbolSupport: true,
          },
        },
      },
    })) as { capabilities?: Record<string, unknown> } | null;

    this.serverCapabilities =
      initResult?.capabilities && typeof initResult.capabilities === 'object'
        ? initResult.capabilities
        : {};
    this.sendNotification('initialized', {});
    this.lastActivityAt = this.now();
  }

  private writeMessage(payload: unknown): void {
    if (!this.child || this.closed || !this.child.stdin.writable) {
      throw new Error(`LSP server ${this.server.serverName} stdin is not writable`);
    }
    this.child.stdin.write(encodeLspMessage(payload));
  }

  private sendNotification(method: string, params: unknown): void {
    this.writeMessage({
      jsonrpc: '2.0',
      method,
      params,
    });
  }

  private sendRequest(
    method: string,
    params: unknown,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request ${method} (${this.server.serverName}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.writeMessage({
          jsonrpc: '2.0',
          id,
          method,
          params,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleIncomingMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as Record<string, unknown>;

    // Response to our request
    if (typeof msg.id === 'number' && !('method' in msg)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: number; message?: string };
        pending.reject(
          new Error(
            `LSP ${pending.method} error (${String(errObj.code ?? 'unknown')}): ${errObj.message ?? 'unknown error'}`,
          ),
        );
        return;
      }
      pending.resolve(msg.result);
      return;
    }

    // Server-to-client request (must receive a response so the server never blocks)
    if (('id' in msg) && typeof msg.method === 'string') {
      this.handleServerRequest(msg.id, msg.method, msg.params);
      return;
    }

    // Server-to-client notification
    if (typeof msg.method === 'string') {
      this.handleServerNotification(msg.method, msg.params);
    }
  }

  private handleServerRequest(id: unknown, method: string, params: unknown): void {
    try {
      if (method === 'workspace/configuration') {
        const items =
          params && typeof params === 'object' && Array.isArray((params as { items?: unknown }).items)
            ? ((params as { items: unknown[] }).items)
            : [];
        this.writeMessage({ jsonrpc: '2.0', id, result: items.map(() => ({})) });
        return;
      }
      if (method === 'workspace/workspaceFolders') {
        this.writeMessage({
          jsonrpc: '2.0',
          id,
          result: [
            {
              uri: filePathToUri(this.projectRoot),
              name: path.basename(this.projectRoot) || 'workspace',
            },
          ],
        });
        return;
      }
      if (
        method === 'client/registerCapability' ||
        method === 'client/unregisterCapability' ||
        method === 'window/workDoneProgress/create' ||
        method === 'workspace/diagnostic/refresh'
      ) {
        this.writeMessage({ jsonrpc: '2.0', id, result: null });
        return;
      }
      this.writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not supported by host client: ${method}` },
      });
    } catch {
      // Ignore write failures if process already exited.
    }
  }

  private handleServerNotification(method: string, params: unknown): void {
    if (method !== 'textDocument/publishDiagnostics' || !params || typeof params !== 'object') {
      return;
    }
    const rec = params as { uri?: unknown; diagnostics?: unknown };
    if (typeof rec.uri !== 'string') return;
    const normalizedPath = uriToFilePath(rec.uri);
    const key = normalizedPath ? filePathToUri(normalizedPath) : rec.uri;
    const seq = ++this.diagSeq;
    const items = formatRawDiagnostics(rec.diagnostics);
    this.diagnosticsCache.set(key, { seq, items });

    const waiters = this.diagnosticWaiters.get(key);
    if (!waiters) return;
    for (const waiter of [...waiters]) {
      if (seq >= waiter.minSeq) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.resolve(items);
      }
    }
    if (waiters.size === 0) {
      this.diagnosticWaiters.delete(key);
    }
  }

  private failAllPending(error: Error): void {
    for (const [, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(error);
    }
    this.pending.clear();
    for (const [, waiters] of this.diagnosticWaiters) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve([]);
      }
    }
    this.diagnosticWaiters.clear();
  }

  /**
   * Synchronizes the disk content of `filePath` into the language server.
   * Returns the canonical `file://` URI and the pre-sync diagnostic sequence number.
   */
  async syncDocumentFromDisk(
    filePath: string,
    languageId: LspLanguageId,
  ): Promise<{ uri: string; preSyncDiagSeq: number; didMutate: boolean }> {
    await this.ensureStarted();
    this.lastActivityAt = this.now();
    const absPath = path.resolve(filePath);
    const uri = filePathToUri(absPath);
    const content = await fs.readFile(absPath, 'utf8');
    const preSyncDiagSeq = this.diagSeq;
    const existing = this.openDocs.get(uri);

    if (!existing) {
      this.openDocs.set(uri, { version: 1, languageId, content });
      this.sendNotification('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId,
          version: 1,
          text: content,
        },
      });
      return { uri, preSyncDiagSeq, didMutate: true };
    }

    if (existing.content !== content) {
      existing.version += 1;
      existing.content = content;
      this.sendNotification('textDocument/didChange', {
        textDocument: {
          uri,
          version: existing.version,
        },
        contentChanges: [{ text: content }],
      });
      this.sendNotification('textDocument/didSave', {
        textDocument: { uri },
      });
      return { uri, preSyncDiagSeq, didMutate: true };
    }

    return { uri, preSyncDiagSeq, didMutate: false };
  }

  /**
   * Retrieves diagnostics for `filePath`, using LSP 3.17 pull diagnostics when
   * supported by the server or waiting for `publishDiagnostics` notifications.
   */
  async getDiagnostics(
    filePath: string,
    languageId: LspLanguageId,
    options?: { settleMs?: number },
  ): Promise<FormattedLspDiagnostic[]> {
    const { uri, preSyncDiagSeq, didMutate } = await this.syncDocumentFromDisk(filePath, languageId);

    if (this.serverCapabilities.diagnosticProvider) {
      try {
        const pullResult = (await this.sendRequest(
          'textDocument/diagnostic',
          { textDocument: { uri } },
          Math.min(this.requestTimeoutMs, 6_000),
        )) as { items?: unknown } | null;
        if (pullResult && Array.isArray(pullResult.items)) {
          const formatted = formatRawDiagnostics(pullResult.items);
          this.diagnosticsCache.set(uri, { seq: ++this.diagSeq, items: formatted });
          return formatted;
        }
      } catch {
        // Fall back to publishDiagnostics cache/waiter if pull diagnostic fails.
      }
    }

    const cached = this.diagnosticsCache.get(uri);
    if (!didMutate && cached) {
      return cached.items;
    }
    if (cached && cached.seq > preSyncDiagSeq) {
      return cached.items;
    }

    const settleMs = options?.settleMs ?? 1_200;
    return new Promise<FormattedLspDiagnostic[]>((resolve) => {
      let waiters = this.diagnosticWaiters.get(uri);
      if (!waiters) {
        waiters = new Set();
        this.diagnosticWaiters.set(uri, waiters);
      }
      const waiter: DiagnosticWaiter = {
        minSeq: preSyncDiagSeq + 1,
        resolve,
        timer: setTimeout(() => {
          waiters?.delete(waiter);
          if (waiters && waiters.size === 0) {
            this.diagnosticWaiters.delete(uri);
          }
          resolve(this.diagnosticsCache.get(uri)?.items ?? []);
        }, settleMs),
      };
      waiters.add(waiter);
    });
  }

  async getDefinition(
    filePath: string,
    languageId: LspLanguageId,
    line1Based: number,
    character1Based: number,
  ): Promise<FormattedLspLocation[]> {
    const { uri } = await this.syncDocumentFromDisk(filePath, languageId);
    const result = await this.sendRequest('textDocument/definition', {
      textDocument: { uri },
      position: {
        line: Math.max(0, Math.floor(line1Based) - 1),
        character: Math.max(0, Math.floor(character1Based) - 1),
      },
    });
    return this.formatLocations(result);
  }

  async getReferences(
    filePath: string,
    languageId: LspLanguageId,
    line1Based: number,
    character1Based: number,
    includeDeclaration = true,
  ): Promise<FormattedLspLocation[]> {
    const { uri } = await this.syncDocumentFromDisk(filePath, languageId);
    const result = await this.sendRequest('textDocument/references', {
      textDocument: { uri },
      position: {
        line: Math.max(0, Math.floor(line1Based) - 1),
        character: Math.max(0, Math.floor(character1Based) - 1),
      },
      context: { includeDeclaration },
    });
    return this.formatLocations(result);
  }

  async getHover(
    filePath: string,
    languageId: LspLanguageId,
    line1Based: number,
    character1Based: number,
  ): Promise<{ contents: string; range?: ReturnType<typeof normalizeRange> } | null> {
    const { uri } = await this.syncDocumentFromDisk(filePath, languageId);
    const result = (await this.sendRequest('textDocument/hover', {
      textDocument: { uri },
      position: {
        line: Math.max(0, Math.floor(line1Based) - 1),
        character: Math.max(0, Math.floor(character1Based) - 1),
      },
    })) as { contents?: unknown; range?: RawLspRange } | null;

    if (!result) return null;
    const text = normalizeHoverContents(result.contents);
    if (!text) return null;
    const clipped =
      text.length > MAX_HOVER_CHARS ? `${text.slice(0, MAX_HOVER_CHARS)}\n…(truncated)` : text;
    return {
      contents: clipped,
      ...(result.range ? { range: normalizeRange(result.range) } : {}),
    };
  }

  async getDocumentSymbols(
    filePath: string,
    languageId: LspLanguageId,
    maxSymbols = 200,
  ): Promise<FormattedLspSymbol[]> {
    const { uri } = await this.syncDocumentFromDisk(filePath, languageId);
    const result = await this.sendRequest('textDocument/documentSymbol', {
      textDocument: { uri },
    });
    const out: FormattedLspSymbol[] = [];
    flattenSymbols(result, out, maxSymbols);
    return out;
  }

  private formatLocations(raw: unknown): FormattedLspLocation[] {
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const out: FormattedLspLocation[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const loc = item as RawLspLocation;
      const targetUri = typeof loc.targetUri === 'string' ? loc.targetUri : loc.uri;
      if (typeof targetUri !== 'string') continue;
      const filePath = uriToFilePath(targetUri);
      if (!filePath) continue;
      const range = loc.targetSelectionRange ?? loc.targetRange ?? loc.range;
      const pos = normalizeRange(range);
      const rel = path.relative(this.projectRoot, filePath);
      const insideProject =
        rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
      out.push({
        path: filePath,
        ...(insideProject ? { relativePath: rel || path.basename(filePath) } : {}),
        ...pos,
      });
    }
    return out;
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    this.failAllPending(new Error(`LSP client ${this.server.serverName} disposed`));
    if (!child || child.exitCode !== null) return;

    try {
      const id = this.nextId++;
      if (child.stdin.writable) {
        child.stdin.write(
          encodeLspMessage({ jsonrpc: '2.0', id, method: 'shutdown', params: null }),
        );
        child.stdin.write(
          encodeLspMessage({ jsonrpc: '2.0', method: 'exit', params: null }),
        );
        child.stdin.end();
      }
    } catch {
      // Ignore write errors during shutdown.
    }

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore kill errors.
        }
        resolve();
      }, 800);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      child.once('close', () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
  }
}

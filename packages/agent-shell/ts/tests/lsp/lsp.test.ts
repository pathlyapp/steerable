import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalExecutor } from '../../src/local-executor.js';
import { LocalScriptRegistry } from '../../src/local-script-registry.js';
import {
  detectLanguageServers,
  encodeLspMessage,
  LspManager,
  LspMessageDecoder,
  LspProtocolError,
  MAX_LSP_HEADER_BYTES,
  resolveLanguageServer,
} from '../../src/lsp/index.js';
import { TOOL_SEARCH_TOOL_NAME, ToolRouter } from '../../src/tool-router.js';

const MOCK_LSP_SERVER_JS = String.raw`
let buf = Buffer.alloc(0);
const docs = new Map();

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const header = Buffer.from('Content-Length: ' + body.length + '\r\n\r\n', 'ascii');
  process.stdout.write(Buffer.concat([header, body]));
}

function computeDiagnostics(text) {
  const lines = text.split(/\r?\n/);
  const diags = [];
  for (let i = 0; i < lines.length; i++) {
    const idx = lines[i].indexOf('TYPE_ERR');
    if (idx >= 0) {
      diags.push({
        range: {
          start: { line: i, character: idx },
          end: { line: i, character: idx + 8 },
        },
        severity: 1,
        code: 'TS2322',
        source: 'mock-ts',
        message: 'Type string is not assignable to number at line ' + (i + 1),
      });
    }
  }
  return diags;
}

function handleMessage(msg) {
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          definitionProvider: true,
          referencesProvider: true,
          hoverProvider: true,
          documentSymbolProvider: true,
        },
      },
    });
    return;
  }
  if (msg.method === 'initialized') {
    // Exercise server-to-client request handling to verify LspClient never deadlocks.
    send({ jsonrpc: '2.0', id: 9001, method: 'workspace/configuration', params: { items: [{}] } });
    return;
  }
  if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null });
    return;
  }
  if (msg.method === 'exit') {
    process.exit(0);
  }
  if (msg.method === 'textDocument/didOpen') {
    const td = msg.params.textDocument;
    docs.set(td.uri, td.text);
    send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: { uri: td.uri, diagnostics: computeDiagnostics(td.text) },
    });
    return;
  }
  if (msg.method === 'textDocument/didChange') {
    const uri = msg.params.textDocument.uri;
    const text = msg.params.contentChanges[0].text;
    docs.set(uri, text);
    send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: { uri, diagnostics: computeDiagnostics(text) },
    });
    return;
  }
  if (msg.method === 'textDocument/definition') {
    const uri = msg.params.textDocument.uri;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        {
          uri,
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 12 },
          },
        },
      ],
    });
    return;
  }
  if (msg.method === 'textDocument/references') {
    const uri = msg.params.textDocument.uri;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        {
          uri,
          range: { start: { line: 0, character: 9 }, end: { line: 0, character: 12 } },
        },
        {
          uri,
          range: { start: { line: 2, character: 14 }, end: { line: 2, character: 17 } },
        },
      ],
    });
    return;
  }
  if (msg.method === 'textDocument/hover') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        contents: { language: 'typescript', value: 'function add(a: number, b: number): number' },
        range: { start: { line: 0, character: 9 }, end: { line: 0, character: 12 } },
      },
    });
    return;
  }
  if (msg.method === 'textDocument/documentSymbol') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        {
          name: 'add',
          kind: 12,
          detail: '(a: number, b: number): number',
          range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
          selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 12 } },
        },
      ],
    });
    return;
  }
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf('\r\n\r\n');
    if (sep < 0) break;
    const header = buf.toString('ascii', 0, sep);
    const m = /content-length:\s*(\d+)/i.exec(header);
    if (!m) process.exit(1);
    const len = Number(m[1]);
    const end = sep + 4 + len;
    if (buf.length < end) break;
    const body = buf.toString('utf8', sep + 4, end);
    buf = buf.subarray(end);
    handleMessage(JSON.parse(body));
  }
});
`;

const tempDirs: string[] = [];
const managers: LspManager[] = [];

afterEach(async () => {
  while (managers.length > 0) {
    await managers.pop()!.dispose();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steerable-lsp-'));
  tempDirs.push(dir);
  return dir;
}

describe('LSP framing & server discovery', () => {
  it('decodes fragmented multibyte JSON-RPC frames and enforces header/body bounds', () => {
    const decoder = new LspMessageDecoder(256);
    const payload = { jsonrpc: '2.0', id: 1, result: { text: '你好 LSP 语义导航' } };
    const encoded = encodeLspMessage(payload);

    expect(decoder.push(encoded.subarray(0, 11))).toEqual([]);
    expect(decoder.push(encoded.subarray(11, 29))).toEqual([]);
    expect(decoder.push(encoded.subarray(29))).toEqual([payload]);

    const hugeHeader = Buffer.alloc(MAX_LSP_HEADER_BYTES + 16, 'a');
    expect(() => decoder.push(hugeHeader)).toThrow(LspProtocolError);

    const tooLarge = Buffer.from('Content-Length: 1024\r\n\r\n{}', 'utf8');
    expect(() => decoder.push(tooLarge)).toThrow(/exceeds 256 bytes/);
  });

  it('degrades silently when disabled or when language server binaries are absent', async () => {
    const emptyDir = await makeTempDir();
    const detected = detectLanguageServers({
      projectRoot: emptyDir,
      homeDir: emptyDir,
      env: { PATH: emptyDir },
    });
    expect(detected.every((d) => !d.available)).toBe(true);
    expect(
      resolveLanguageServer('typescript', {
        projectRoot: emptyDir,
        homeDir: emptyDir,
        env: { PATH: emptyDir, STEERABLE_LSP_DISABLED: '1' },
      }),
    ).toBeNull();
  });
});

describe('LspManager + ToolRouter end-to-end stdio JSON-RPC lifecycle', () => {
  it('exposes deferred LSP tools via tool_search, serves semantic queries, enforces fence-path, attaches bounded post-write diagnostics, and evicts idle servers', async () => {
    const workspace = await makeTempDir();
    const outsideDir = await makeTempDir();
    const serverScript = path.join(workspace, 'mock-lsp.cjs');
    await fs.writeFile(serverScript, MOCK_LSP_SERVER_JS, 'utf8');

    const srcDir = path.join(workspace, 'src');
    await fs.mkdir(srcDir, { recursive: true });
    const sampleFile = path.join(srcDir, 'math.ts');
    await fs.writeFile(
      sampleFile,
      [
        'export function add(a: number, b: number): number {',
        '  const bad = "TYPE_ERR";',
        '  return a + b;',
        '}',
      ].join('\n'),
      'utf8',
    );
    const outsideFile = path.join(outsideDir, 'secret.ts');
    await fs.writeFile(outsideFile, 'export const secret = 42;\n', 'utf8');

    let fakeClock = 1_000;
    const manager = new LspManager({
      now: () => fakeClock,
      idleTtlMs: 300_000,
      sweepIntervalMs: 0,
      overrides: {
        typescript: {
          command: process.execPath,
          args: [serverScript],
          serverName: 'mock-ts-lsp',
        },
      },
    });
    managers.push(manager);

    const executor = new LocalExecutor(undefined, async (content, edits) => {
      let next = content;
      for (const edit of edits) {
        next = next.replace(edit.oldText, edit.newText);
      }
      return {
        content: next,
        diff: '--- a/math.ts\n+++ b/math.ts\n',
        matches: [{ level: 'exact', startLine: 0, oldLineCount: 1 }],
      };
    });
    const router = new ToolRouter(executor, new LocalScriptRegistry());
    router.setLspManager(manager);

    // 1. Deferred exposure: absent from direct listModelSchemas, discoverable via tool_search
    const directNames = router.listModelSchemas().map((s) => s.name);
    expect(directNames).toContain(TOOL_SEARCH_TOOL_NAME);
    expect(directNames).not.toContain('lsp_diagnostics');

    const searched = (await router.execute({
      name: TOOL_SEARCH_TOOL_NAME,
      arguments: { query: 'lsp diagnostics definition hover' },
    })) as { matches: Array<{ name: string }> };
    expect(searched.matches.map((m) => m.name)).toEqual(
      expect.arrayContaining(['lsp_diagnostics', 'lsp_definition', 'lsp_hover']),
    );

    // 2. fence-path boundary enforcement blocks escaping projectRoot
    const escaped = (await router.execute(
      { name: 'lsp_diagnostics', arguments: { path: outsideFile } },
      { projectRoot: workspace },
    )) as { success: boolean; code: string };
    expect(escaped.success).toBe(false);
    expect(escaped.code).toBe('PATH_OUTSIDE_WORKSPACE');

    // 3. Read-only semantic tools: diagnostics, definition, references, hover, document_symbols
    const diags = (await router.execute(
      { name: 'lsp_diagnostics', arguments: { path: 'src/math.ts' } },
      { projectRoot: workspace },
    )) as {
      success: boolean;
      errorCount: number;
      diagnostics: Array<{ line: number; code: string; message: string }>;
    };
    expect(diags.success).toBe(true);
    expect(diags.errorCount).toBe(1);
    expect(diags.diagnostics[0]).toMatchObject({ line: 2, code: 'TS2322' });

    const defs = (await router.execute(
      { name: 'lsp_definition', arguments: { path: 'src/math.ts', line: 1, character: 17 } },
      { projectRoot: workspace },
    )) as { success: boolean; locations: Array<{ relativePath: string; preview: string }> };
    expect(defs.success).toBe(true);
    expect(defs.locations[0]).toMatchObject({
      relativePath: path.join('src', 'math.ts'),
      preview: 'export function add(a: number, b: number): number {',
    });

    const refs = (await router.execute(
      { name: 'lsp_references', arguments: { path: 'src/math.ts', line: 1, character: 17 } },
      { projectRoot: workspace },
    )) as { success: boolean; total: number };
    expect(refs.success).toBe(true);
    expect(refs.total).toBe(2);

    const hover = (await router.execute(
      { name: 'lsp_hover', arguments: { path: 'src/math.ts', line: 1, character: 17 } },
      { projectRoot: workspace },
    )) as { success: boolean; found: boolean; contents: string };
    expect(hover).toMatchObject({
      success: true,
      found: true,
    });
    expect(hover.contents).toContain('function add(a: number, b: number): number');

    const symbols = (await router.execute(
      { name: 'lsp_document_symbols', arguments: { path: 'src/math.ts' } },
      { projectRoot: workspace },
    )) as { success: boolean; symbols: Array<{ name: string; kind: string }> };
    expect(symbols.success).toBe(true);
    expect(symbols.symbols).toEqual([expect.objectContaining({ name: 'add', kind: 'function' })]);

    // 4. Post-write incremental diagnostics on local_write_file & local_edit_file
    await router.execute(
      { name: 'local_read_file', arguments: { path: 'src/math.ts' } },
      { projectRoot: workspace },
    );
    const editBroken = (await router.execute(
      {
        name: 'local_edit_file',
        arguments: {
          path: 'src/math.ts',
          edits: [{ oldText: 'return a + b;', newText: 'const second = "TYPE_ERR";\n  return a + b;' }],
        },
      },
      { projectRoot: workspace },
    )) as { success: boolean; lspDiagnostics?: { errorCount: number } };
    expect(editBroken.success).toBe(true);
    expect(editBroken.lspDiagnostics?.errorCount).toBe(2);

    const writeClean = (await router.execute(
      {
        name: 'local_write_file',
        arguments: {
          path: 'src/clean.ts',
          content: 'export const ok = 123;\n',
          createDirs: true,
        },
      },
      { projectRoot: workspace },
    )) as { success: boolean; lspDiagnostics?: { errorCount: number } };
    expect(writeClean.success).toBe(true);
    expect(writeClean.lspDiagnostics?.errorCount).toBe(0);

    // 5. 5-minute idle eviction reaps the pooled child process
    expect(manager.activeClientCount()).toBe(1);
    fakeClock += 305_000;
    const evicted = await manager.evictIdle(fakeClock);
    expect(evicted).toBe(1);
    expect(manager.activeClientCount()).toBe(0);
  });
});
